// Pump Paper Sharpest 6h — a paper-only pump.fun bonding-curve bot.
//
// Six hours is a sprint, and on a bonding curve the only move that reliably pays for
// the ~1.25% fee each way is the first repricing of a launch that other buyers pile
// into. So this bot snipes fresh launches, but only the ones that do not look bundled:
// the creator's own opening buy is modest, only a handful of other wallets are in with
// it, nobody meaningful has sold yet, and the creator has not sold at all. A launch
// bundled by many wallets in its first slots is usually a cluster waiting to dump.
//
// Every bet is small (0.05 SOL at most, and never more than the 1%-of-real-reserve cap)
// and every exit is mechanical and fast: take profit at +15%, cut at -12%, out
// immediately if the creator sells, and out after ~4 seconds regardless — on the dev
// window, holding longer only gave the dump time to arrive. Many small, capped losses
// against occasional fast repricings — and the small stake keeps drawdown far inside
// the 50% guardrail while the sheer number of launches clears the 20-coin round-trip
// guardrail many times over.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over insertion-ordered
// maps fed by the batch stream, so the two graded executions agree byte for byte.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MAX_AGE = 5; // slots since create: decide inside the opening repricing
const STAKE = 50_000_000n; // 0.05 SOL target per coin
const MIN_BUY = 12_000_000n; // 0.012 SOL: also clears the 0.01 round-trip guardrail
const MIN_RQ = (12n * SOL) / 10n; // 1.2 SOL real reserve (so the 1% cap allows MIN_BUY)
const MAX_RQ = 25n * SOL;
const MAX_DEV_BUY = 2n * SOL; // creator's opening buy, at most
const MAX_BUYERS = 4; // distinct non-creator buyers seen before entry
const MAX_SELL_SHARE = 0.25; // sold-by-others / bought, at most
const MIN_RUNUP = 1.0; // price vs create price
const MAX_RUNUP = 3.0;
const TP = 1.15; // sell whole at +15% liquidation value over cost
const SL = 0.88; // sell whole at -12%
const TRAIL_ARM = 1.18;
const TRAIL_KEEP = 0.78; // sell at 78% of the peak value ratio once armed
const MAX_HOLD = 10; // slots (~4s)
const BUY_SLIP = 10_000; // a snipe that waits for a better price is not a snipe
const FEE_BPS = 125n;

interface Coin {
  created: number;
  creator: string;
  price0: number;
  devBuy: bigint;
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  done: boolean;
}

interface Held {
  since: number;
  peakRatio: number;
  devSoldAtOpen: boolean;
  sellSent: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();

function liquidation(state: BotState, mint: Pubkey): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0n;
  const tokens = pos.token_amount;
  const gross = (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
  return gross - (gross * FEE_BPS) / 10_000n;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const caps = state.hello.caps;
  const tx = state.txFeeLamports();

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const vt = Number(e.virtual_token_reserves);
      coins.set(e.mint, {
        created: e.slot,
        creator: e.creator,
        price0: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
        devBuy: 0n,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        devSold: false,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.quote_amount);
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.created) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) c.done = true;
    }
  }

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { since: now, peakRatio: 1, devSoldAtOpen: c?.devSold ?? false, sellSent: false };
      held.set(mint, h);
    }
    if (h.sellSent || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = liquidation(state, mint);
    const ratio = pos.cost_lamports > 0n ? Number(value) / Number(pos.cost_lamports) : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const exit =
      ratio >= TP ||
      ratio <= SL ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_KEEP) ||
      now - h.since >= MAX_HOLD ||
      (c !== undefined && c.devSold && !h.devSoldAtOpen);
    if (!exit || free < tx) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    h.sellSent = true;
    if (c !== undefined) c.done = true;
    free -= tx;
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
  }

  // ---- entries: fresh launches that pass the rug filter ------------------
  let committed = state.committedPositionCount();
  for (const [mint, c] of coins) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (c.done) continue;
    const age = now - c.created;
    if (age > MAX_AGE) {
      c.done = true;
      continue;
    }
    if (committed >= caps.max_open_positions) continue;
    if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
    if (c.devSold) {
      c.done = true;
      continue;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const rq = curve.real_quote_reserves;
    if (rq < MIN_RQ || rq > MAX_RQ) continue;
    if (c.devBuy > MAX_DEV_BUY) continue;
    if (c.buyers.size > MAX_BUYERS) continue;
    if (c.bought > 0n && Number(c.soldByOthers) > MAX_SELL_SHARE * Number(c.bought)) continue;
    const vt = Number(curve.virtual_token_reserves);
    const price = vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
    if (c.price0 <= 0 || price <= 0) continue;
    const runup = price / c.price0;
    if (runup < MIN_RUNUP || runup > MAX_RUNUP) continue;
    const cap = state.maxBuyLamports(mint);
    const amount = STAKE < cap ? STAKE : cap;
    if (amount < MIN_BUY || free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP });
    held.set(mint, { since: now, peakRatio: 1, devSoldAtOpen: false, sellSent: false });
    c.done = true;
    committed++;
    free -= amount + tx;
  }

  return orders;
}

await runBot({ onBatch });
