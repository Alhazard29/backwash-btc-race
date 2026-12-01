// Backwash: a one-position washout buyer for the 4-hour cbBTC scalp race (agent-fun/bars-replay/v1).
//
// Every 240 batches is one session. In a session the bot waits for the close to fall a set distance
// under the session's highest close, buys the whole account in ten slices over five bars, rides it
// with a trailing stop and a profit target, and sells in ten slices, pausing a bar or two while the
// close is still ticking up. One round trip is the twenty
// trades the race asks for; a session with no washout tops the count up with the smallest trades.
// No clock, no environment, no randomness: the same bars always give the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SESSION = 240; // batches per session: the race window
const DROP_START = 55; // bps under the session high that arms a buy at the session's first bar
const DROP_END = 35; // ... easing to this by bar DROP_EASE
const DROP_EASE = 150;
const LAST_ENTRY = 190; // no new position after this bar of the session
const SLICES = 10; // orders per side of the round trip
const PER_BAR = 2; // orders sent per bar while building or leaving
const TRAIL_ARM = 80; // bps of gain that arm the trailing stop
const TRAIL_GIVE = 40; // bps given back from the best close that fire it
const TARGET = 90; // bps of gain that take the profit outright
const EXIT_BAR = 228; // leave from this bar whatever happened
const CHURN_BAR = 205; // from here, top the trade count up if it is short
const NEED = 20; // trades a session must show
const EXIT_PATIENCE = 3; // bars the exit may pause while the close is still ticking up
const SLIP = 100; // max_slippage_bps on every order

type Phase = 'wait' | 'build' | 'hold' | 'exit' | 'churn' | 'done';

let phase: Phase = 'wait';
let high = 0; // highest close of the session
let prevClose = 0;
let entry = 0; // close when the buy was decided
let best = 0; // best close since entry
let buysLeft = 0;
let sellsLeft = 0;
let tripDone = false;
let sessionTrades = 0;
let exitWaits = 0;

function priceOf(state: BarsState, symbol: string): number {
  const s = state.symbols.get(symbol)!;
  return Number(state.close(symbol)!) / 10 ** s.price_scale;
}

function buySlices(state: BarsState, symbol: string, minNotional: bigint): OrderInput[] {
  const out: OrderInput[] = [];
  let cash = state.cash;
  for (let k = 0; k < PER_BAR && buysLeft > 0; k++) {
    let amount = buysLeft === 1 ? cash : cash / BigInt(buysLeft);
    if (amount < minNotional) amount = minNotional;
    if (cash - amount < minNotional) amount = cash; // never strand less than one order of cash
    if (amount < minNotional || amount > cash) break;
    out.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIP });
    cash -= amount;
    buysLeft--;
    if (cash < minNotional) buysLeft = 0;
  }
  return out;
}

function sellSlices(state: BarsState, symbol: string, minNotional: bigint): OrderInput[] {
  const out: OrderInput[] = [];
  let qty = state.positions.get(symbol)?.qty ?? 0n;
  const floor = (minNotional * 1003n) / 1000n; // a little over the minimum, valued at the latest close
  for (let k = 0; k < PER_BAR && qty > 0n; k++) {
    let part = sellsLeft <= 1 ? qty : qty / BigInt(sellsLeft);
    if (part < qty && state.value(symbol, part) < floor) {
      // grow the slice until it is worth the minimum
      const whole = state.value(symbol, qty);
      part = whole > 0n ? (qty * floor) / whole + 1n : qty;
    }
    if (part >= qty || state.value(symbol, qty - part) < floor / 4n) part = qty;
    out.push({ side: 'sell', symbol, qty: part, max_slippage_bps: SLIP });
    qty -= part;
    if (sellsLeft > 1) sellsLeft--;
  }
  return out;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0]!.symbol;
    if (state.close(symbol) === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const bar = batch.seq % SESSION;
    const close = priceOf(state, symbol);
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) sessionTrades++;

    if (bar === 0) {
      phase = 'wait';
      high = close;
      prevClose = close;
      tripDone = false;
      sessionTrades = 0;
      exitWaits = 0;
    }
    if (close > high) high = close;
    const held = state.positions.get(symbol)?.qty ?? 0n;
    const left = SESSION - 1 - bar; // batches still to come in this session
    let orders: OrderInput[] = [];

    if (phase === 'wait') {
      const need = DROP_START + (DROP_END - DROP_START) * Math.min(1, bar / DROP_EASE);
      const drop = (1 - close / high) * 10_000;
      if (!tripDone && bar <= LAST_ENTRY && drop >= need && close > prevClose && state.cash >= minNotional) {
        phase = 'build';
        entry = close;
        best = close;
        buysLeft = SLICES;
        orders = buySlices(state, symbol, minNotional);
        if (buysLeft === 0) phase = 'hold';
      } else if (bar >= CHURN_BAR && sessionTrades < NEED && held === 0n && left >= 2 && state.cash >= minNotional) {
        phase = 'churn';
        orders = [{ side: 'buy', symbol, notional_quote_units: minNotional, max_slippage_bps: SLIP }];
      }
    } else if (phase === 'churn') {
      if (held > 0n) orders = [{ side: 'sell', symbol, qty: held, max_slippage_bps: SLIP }];
      else if (sessionTrades < NEED && left >= 2 && state.cash >= minNotional) {
        orders = [{ side: 'buy', symbol, notional_quote_units: minNotional, max_slippage_bps: SLIP }];
      } else if (sessionTrades >= NEED) phase = 'done';
    } else if (phase === 'build' || phase === 'hold') {
      if (close > best) best = close;
      const gain = (close / entry - 1) * 10_000;
      const bestGain = (best / entry - 1) * 10_000;
      const give = (best / close - 1) * 10_000;
      const leave = (bestGain >= TRAIL_ARM && give >= TRAIL_GIVE) || gain >= TARGET || bar >= EXIT_BAR;
      if (leave) {
        phase = 'exit';
        sellsLeft = SLICES;
        if (held > 0n) orders = sellSlices(state, symbol, minNotional);
      } else if (phase === 'build') {
        orders = buySlices(state, symbol, minNotional);
        if (buysLeft === 0) phase = 'hold';
      }
    } else if (phase === 'exit') {
      if (held > 0n) {
        // The pool lags the market by a bar or two: a close that just ticked up tends to be followed
        // by another, so the remaining slices wait for it, a few bars at most and never near the end.
        if (close > prevClose && exitWaits < EXIT_PATIENCE && bar < SESSION - 8) exitWaits++;
        else orders = sellSlices(state, symbol, minNotional);
      } else {
        tripDone = true;
        exitWaits = 0;
        phase = 'wait';
      }
    }

    prevClose = close;
    if (left < 1) return []; // the last batch of a session: an order here could not fill inside it
    return orders;
  },
});
