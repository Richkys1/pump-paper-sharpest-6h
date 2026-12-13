// Pump Paper Sharpest 6h — a paper-only pump.fun bonding-curve bot.
//
// Idea, in one breath: most fresh curves are bundled launches that get dumped, so this bot
// ignores a coin until it is a few minutes old, then only buys when the recent tape shows
// broad, accelerating buy pressure (net SOL in, several distinct buyers, price rising and
// sitting near its short-window high). The first buy is deliberately small; size is added
// only while the price holds at or above the last buy and flow stays positive, so false
// starts cost little and the rare runner gets real size. Exits are mechanical: a stop
// against cost, a trailing stop once a position has been meaningfully up, a hard time
// limit, and an immediate exit when short-window flow turns sharply negative.
//
// The competition guardrail needs a round trip of at least 0.01 SOL on at least 20 coins.
// Main entries may not reach 20 distinct coins inside six hours, so until 26 coins have
// completed a round trip the bot also runs tiny 0.02 SOL probes on liquid, non-falling
// curves and sells each probe as soon as it lands. A probe costs roughly the round-trip
// fees on 0.02 SOL — cheap insurance for the gate, never a profit engine.
//
// Deterministic: no clock, no randomness, no I/O. Iteration is over insertion-ordered
// maps fed by the batch stream, so the two graded executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW = 45; // slots of tape the entry signal reads (~18s)
const MIN_AGE = 400; // slots since create before a main entry (~2.7 min)
const MIN_RQ = 3 * SOL; // real SOL reserve bounds at entry
const MAX_RQ = 70 * SOL;
const MIN_NET = 1.2 * SOL; // net buy SOL inside WINDOW
const MIN_BUYS = 4;
const MIN_BUYERS = 4;
const MIN_UP = 0.04; // price rise across the window
const MAX_UP = 1.2;
const NEAR_HIGH = 0.94;
const FIRST_BUY = 80_000_000n; // 0.08 SOL, further capped at 1% of real reserve
const ADD_BUY = 250_000_000n; // 0.25 SOL per pyramid add
const MIN_BUY = 30_000_000n; // 0.03 SOL smallest main buy worth sending
const MAX_SPENT = 2_200_000_000n; // 2.2 SOL total sent into one coin
const ADD_GAP = 20; // slots between adds
const STOP = 0.82; // sell when liquidation value <= 82% of cost
const TRAIL_ARM = 1.08; // trailing stop arms after +8%
const TRAIL_KEEP = 0.74; // ...and sells at 74% of the peak value ratio
const MAX_HOLD = 1200; // slots (~8 min) hard time limit
const COOLDOWN = 200;
const MAX_ENTRIES_PER_COIN = 2;
const MAX_EXPOSURE = 6_500_000_000n; // 6.5 SOL of open cost at most
const BUY_SLIP = 1200;
const PROBE_BUY = 20_000_000n; // 0.02 SOL gate probe
const PROBE_TARGET_COINS = 26;
const PROBE_MIN_RQ = 10 * SOL;
const FEE_BPS = 125n; // protocol + creator, for liquidation estimates

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, scaled
}

interface Coin {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  since: number;
  peakRatio: number;
  sent: bigint;
  lastBuySlot: number;
  lastBuyPrice: number;
  probe: boolean;
  sellSent: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>();
const boughtFilled = new Set<Pubkey>();

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, trades: [], entries: 0, lastExit: -1_000_000_000 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Estimated SOL back from selling the whole position now, curve fees deducted. */
function liquidation(state: BotState, mint: Pubkey): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0n;
  const tokens = pos.token_amount;
  const gross = (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
  return gross - (gross * FEE_BPS) / 10_000n;
}

interface Signal {
  ok: boolean;
  net: number;
}

function signal(c: Coin, now: number, rq: bigint): Signal {
  const no = { ok: false, net: 0 };
  if (rq < BigInt(MIN_RQ) || rq > BigInt(MAX_RQ)) return no;
  if (c.created === null || now - c.created < MIN_AGE) return no;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const buyers = new Set<string>();
  for (const tr of c.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  const net = buySol - sellSol;
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return no;
  if (net < MIN_NET || sellSol > 0.6 * buySol) return no;
  if (startPrice <= 0 || last <= 0) return no;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return no;
  if (last < high * NEAR_HIGH) return no;
  if (netNew <= 0 || netNew < 0.8 * netOld) return no;
  return { ok: true, net };
}

function recentNet(c: Coin, now: number, w: number): number {
  let net = 0;
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const tr = c.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const caps = state.hello.caps;
  const tx = state.txFeeLamports();

  // Fold fills into round-trip bookkeeping.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtFilled.add(f.mint);
    if (f.side === 'sell' && boughtFilled.has(f.mint)) roundTripped.add(f.mint);
  }

  // Fold events into tapes.
  const touched = new Set<Pubkey>();
  for (const e of batch.events) {
    const c = coinOf(e.mint);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      c.created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      c.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount),
        user: e.user,
        price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
      });
      if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
    }
  }

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    const h = held.get(mint);
    if (h === undefined) {
      // A position we did not record (should not happen): adopt it, exit by time.
      held.set(mint, { since: now, peakRatio: 1, sent: pos.cost_lamports, lastBuySlot: now, lastBuyPrice: priceOf(state, mint), probe: false, sellSent: false });
      continue;
    }
    if (h.sellSent || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = liquidation(state, mint);
    const ratio = pos.cost_lamports > 0n ? Number(value) / Number(pos.cost_lamports) : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const c = coinOf(mint);
    const flowCrash = recentNet(c, now, 15) < -1.5 * SOL && ratio < 1.2;
    const exit =
      h.probe ||
      ratio <= STOP ||
      (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_KEEP) ||
      now - h.since >= MAX_HOLD ||
      flowCrash;
    if (!exit) continue;
    if (free < tx) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    h.sellSent = true;
    c.lastExit = now;
    free -= tx;
  }

  // Drop held records for positions that are gone and have nothing pending.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
  }

  let committed = state.committedPositionCount();
  let exposure = 0n;
  for (const pos of state.positions.values()) exposure += pos.cost_lamports;

  // ---- pyramid adds into strength ---------------------------------------
  for (const [mint, h] of held) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (h.probe || h.sellSent || pendingMints.has(mint)) continue;
    if (!state.positions.has(mint)) continue;
    if (now - h.lastBuySlot < ADD_GAP || h.sent >= MAX_SPENT) continue;
    if (exposure >= MAX_EXPOSURE) continue;
    const c = coinOf(mint);
    const price = priceOf(state, mint);
    if (price <= 0 || price < h.lastBuyPrice * 0.99) continue;
    if (recentNet(c, now, WINDOW) < 0.3 * SOL) continue;
    const cap = state.maxBuyLamports(mint);
    let amount = ADD_BUY;
    if (amount > cap) amount = cap;
    if (amount > MAX_SPENT - h.sent) amount = MAX_SPENT - h.sent;
    if (amount < MIN_BUY || free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP });
    h.sent += amount;
    h.lastBuySlot = now;
    h.lastBuyPrice = price;
    exposure += amount;
    free -= amount + tx;
  }

  // ---- new main entries, strongest net flow first ------------------------
  if (committed < caps.max_open_positions && exposure < MAX_EXPOSURE) {
    const candidates: { mint: Pubkey; net: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      const c = coinOf(mint);
      if (c.entries >= MAX_ENTRIES_PER_COIN || now - c.lastExit < COOLDOWN) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const s = signal(c, now, curve.real_quote_reserves);
      if (s.ok) candidates.push({ mint, net: s.net });
    }
    candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of candidates) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (committed >= caps.max_open_positions || exposure >= MAX_EXPOSURE) break;
      const cap = state.maxBuyLamports(mint);
      const amount = FIRST_BUY < cap ? FIRST_BUY : cap;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP });
      const c = coinOf(mint);
      c.entries++;
      held.set(mint, { since: now, peakRatio: 1, sent: amount, lastBuySlot: now, lastBuyPrice: priceOf(state, mint), probe: false, sellSent: false });
      committed++;
      exposure += amount;
      free -= amount + tx;
    }
  }

  // ---- gate probes: tiny round trips until enough coins are banked -------
  const probeActive = [...held.values()].some((h) => h.probe);
  if (!probeActive && roundTripped.size < PROBE_TARGET_COINS && committed < caps.max_open_positions - 1) {
    if (orders.length < caps.max_orders_per_batch) {
      let best: Pubkey | null = null;
      let bestRq = 0n;
      for (const mint of touched) {
        if (roundTripped.has(mint) || held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < BigInt(PROBE_MIN_RQ)) continue;
        const c = coinOf(mint);
        if (c.created === null || now - c.created < 200) continue;
        if (recentNet(c, now, WINDOW) < 0.2 * SOL) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          best = mint;
        }
      }
      if (best !== null && free >= PROBE_BUY + tx && state.maxBuyLamports(best) >= PROBE_BUY) {
        orders.push({ side: 'buy', mint: best, quote_lamports: PROBE_BUY, max_slippage_bps: BUY_SLIP });
        held.set(best, { since: now, peakRatio: 1, sent: PROBE_BUY, lastBuySlot: now, lastBuyPrice: priceOf(state, best), probe: true, sellSent: false });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
