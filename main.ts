// Pump.fun Sharpe Sprint — cleanest paper bot.
//
// Paper money only: this bot trades on the house replay, never real funds, no
// wallet signing of trades, no real orders, no exchange API keys. It runs as
// `node /bot/main.ts` on Node 22 (types stripped, no build, no install).
//
// Idea: hourly Sharpe rewards STEADY controlled gains, not moonshots. So the
// bot takes many small, diversified momentum round trips and cuts losers fast:
//   - Enter a fresh bonding curve only after it has matured a little and its
//     recent tape shows real buying: several distinct buyers, net SOL flowing
//     in, price rising but not vertical, sitting near its window high.
//   - First buy small (0.05 SOL), add once into strength (0.03 SOL), never
//     more than 0.08 SOL in one coin, never more than 4 momentum coins at once
//     (the 5th position slot stays free for guardrail probes).
//   - Exit whole on the first of: a stop loss against cost, a trailing stop
//     once the position is up, a fade (net SOL flowing out), or a time limit.
//   - Guardrail probes: the entry needs a round trip of at least 0.01 SOL on
//     at least 20 distinct mints. When momentum entries are scarce, the bot
//     opens tiny probe round trips (0.02 SOL) on liquid curves and sells them
//     as soon as they land, so the guardrail is met even on a quiet window.
//   - Deterministic by construction: no clock, no environment, no
//     Math.random; every decision follows only from the hello and batch
//     stream, iterating insertion-ordered maps. Diagnostics go to stderr;
//     stdout carries replies only (the shim owns that).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tuning ---------------------------------------------------------------
const ENTRY_WINDOW_SLOTS = 30; // tape lookback for the entry signal
const MIN_AGE_SLOTS = 8; // slots after CreateEvent before an entry is allowed
const MIN_BUYS = 4; // buy trades inside the window
const MIN_BUYERS = 4; // distinct buying wallets inside the window
const MIN_NET_SOL = 0.5; // net SOL flowing in over the window
const MIN_PRICE_UP = 0.04; // price now vs window start, at least +4%
const MAX_PRICE_UP = 0.8; // at most +80% inside one window (skip verticals)
const NEAR_HIGH = 0.92; // price now at least 92% of the window high
const STILL_RISING_SLOTS = 15; // price must still be climbing over this span
const STILL_RISING_MIN = 0.02; // ... by at least +2%
const MIN_RQ_SOL = 1; // curve real SOL at entry, at least 1 SOL
const MAX_RQ_SOL = 80; // ... and at most 80 SOL (skip the crowded giants)
const MAX_BUYER_SHARE = 0.5; // largest single buyer at most 50% of window buys
const FIRST_BUY_SOL = 0.05;
const ADD_SOL = 0.03;
const MAX_STAKE_SOL = 0.08;
const ADD_STEP = 0.1; // add only 10% above the last buy's price
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10_000;
const STOP_LOSS = 0.95; // sell when value falls to 95% of cost
const TRAIL_ARM = 1.25; // trailing stop arms once value reaches 125% of cost
const TRAIL_DROP = 0.15; // ... then sell on a 15% fall from the peak
const MAX_HOLD_SLOTS = 4000; // time limit on a position
const FADE_NET_SOL = -1.0; // sell when net SOL over the window falls below -1
const RIDE_RQ_SOL = 30; // hold on (no trail/fade exit) once real SOL passes this: completion is near
const COOLDOWN_SLOTS = 60; // wait after an exit before re-entering a mint
const MAX_MAIN_POSITIONS = 4; // momentum slots; slot 5 stays free for probes
const PROBE_SOL = 0.02;
const PROBE_MIN_GAP_SLOTS = 300;
const MAX_PROBES = 20;
const TARGET_DISTINCT_MINTS = 24; // aim above the 20-mint guardrail

// ---- per-curve tape -------------------------------------------------------
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CurveTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  /** Price samples taken when a trade arrived, {slot, price}; pruned to the window. */
  prices: { slot: number; price: number }[];
  /** Highest price seen inside the current entry window. */
  windowHigh: number;
  /** Price at the start of the current entry window. */
  windowStartPrice: number;
  windowStartSlot: number;
}

interface PositionBook {
  entrySlot: number;
  peakRatio: number; // best value/cost seen
  entries: number; // buys taken on this mint
  lastBuyPrice: number;
  probe: boolean;
}

const tapes = new Map<Pubkey, CurveTape>();
const books = new Map<Pubkey, PositionBook>();
const cooldownUntil = new Map<Pubkey, number>();
const roundTripped = new Set<Pubkey>(); // mints with a completed >=0.01 SOL round trip
const boughtSol = new Map<Pubkey, number>(); // SOL spent per mint (filled buys)
let lastProbeSlot = -1_000_000;
let probeCount = 0;

/** Price in SOL per token from virtual reserves (float; comparisons only). */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function tapeFor(mint: Pubkey): CurveTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, trades: [], prices: [], windowHigh: 0, windowStartPrice: 0, windowStartSlot: -1 };
    tapes.set(mint, t);
  }
  return t;
}

/** Window stats for one curve: buys, distinct buyers, net SOL, biggest buyer share. */
function windowStats(t: CurveTape, sinceSlot: number): {
  buys: number;
  buyers: number;
  netSol: number;
  biggestShare: number;
} {
  let buys = 0;
  let netSol = 0;
  let buySol = 0;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot < sinceSlot) continue;
    if (tr.buy) {
      buys += 1;
      buySol += tr.sol;
      buyers.add(tr.user);
      perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
    }
    netSol += tr.buy ? tr.sol : -tr.sol;
  }
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  return { buys, buyers: buyers.size, netSol, biggestShare: buySol > 0 ? biggest / buySol : 1 };
}

/** Value of a holding in SOL at the curve's latest price. */
function holdingValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return Number(tokens) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
}

await runBot({
  onHello(state) {
    console.error(
      `sharpe-bot hello: capital=${Number(state.hello.capital.lamports) / SOL} SOL ` +
        `maxPositions=${state.hello.caps.max_open_positions} ` +
        `seed=${state.hello.seed}`,
    );
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    const committed = state.committedPositionCount();

    // --- fold this batch's events into the tapes ---------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint);
        if (t.createdSlot === null) t.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint);
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user });
        const curve = state.curves.get(e.mint);
        if (curve !== undefined && !curve.complete) {
          t.prices.push({ slot: e.slot, price: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) });
        }
      }
    }
    // Prune trades and price samples older than the entry window; refresh window price anchors.
    for (const [mint, t] of tapes) {
      const since = slot - ENTRY_WINDOW_SLOTS;
      while (t.trades.length > 0 && t.trades[0].slot < since) t.trades.shift();
      while (t.prices.length > 0 && t.prices[0].slot < since) t.prices.shift();
      const curve = state.curves.get(mint);
      if (curve !== undefined && !curve.complete) {
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (t.windowStartSlot < since || t.windowStartSlot === -1) {
          t.windowStartSlot = slot;
          t.windowStartPrice = p;
          t.windowHigh = p;
        } else if (p > t.windowHigh) {
          t.windowHigh = p;
        }
      }
      // Drop tapes of completed curves with no open position (memory hygiene).
      if (curve !== undefined && curve.complete && !state.positions.has(mint) && t.trades.length === 0) {
        tapes.delete(mint);
      }
    }

    // --- record filled buys/sells for the round-trip guardrail -------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        boughtSol.set(f.mint, (boughtSol.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
      } else if (f.side === 'sell' && (boughtSol.get(f.mint) ?? 0) >= 0.01) {
        roundTripped.add(f.mint);
      }
    }
    // A position the replay closed (complete/flatten) counts as a round trip too.
    for (const [mint] of state.positions) {
      if ((boughtSol.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
    }

    // --- exits first: stop loss, trailing stop, fade, time limit ------------
    for (const [mint, pos] of state.positions) {
      const book = books.get(mint);
      if (book === undefined) continue; // position we did not open (should not happen)
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = holdingValueSol(state, mint, pos.token_amount);
      if (valueSol <= 0 || costSol <= 0) continue;
      const ratio = valueSol / costSol;
      if (ratio > book.peakRatio) book.peakRatio = ratio;
      const t = tapes.get(mint);
      const stats = t === undefined ? null : windowStats(t, slot - ENTRY_WINDOW_SLOTS);
      const held = slot - book.entrySlot;
      const curve = state.curves.get(mint);
      const rqSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
      const riding = rqSol >= RIDE_RQ_SOL; // near completion: let it run
      let reason: string | null = null;
      if (ratio <= STOP_LOSS) reason = 'stop-loss';
      else if (!riding && book.peakRatio >= TRAIL_ARM && ratio <= book.peakRatio * (1 - TRAIL_DROP)) reason = 'trailing-stop';
      else if (!riding && stats !== null && stats.netSol <= FADE_NET_SOL) reason = 'fade';
      else if (held >= MAX_HOLD_SLOTS && ratio < 0.98) reason = 'time-limit';
      if (reason !== null) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        books.delete(mint);
        cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
        console.error(`exit ${mint.slice(0, 8)} ${reason} ratio=${ratio.toFixed(3)} held=${held}`);
      }
    }

    // --- pyramid into strength on open momentum positions -------------------
    const openMain = [...state.positions.keys()].filter((m) => books.get(m)?.probe !== true).length;
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const book = books.get(mint);
      if (book === undefined || book.probe) continue;
      if (book.entries >= 2) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= MAX_STAKE_SOL - 0.001) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p < book.lastBuyPrice * (1 + ADD_STEP)) continue;
      const t = tapes.get(mint);
      const stats = t === undefined ? null : windowStats(t, slot - ENTRY_WINDOW_SLOTS);
      if (stats === null || stats.netSol < MIN_NET_SOL / 2) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = BigInt(Math.floor(Math.min(ADD_SOL, MAX_STAKE_SOL - costSol) * SOL));
      if (amount <= 0n || cap < amount) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      book.entries += 1;
      book.lastBuyPrice = p;
      console.error(`pyramid ${mint.slice(0, 8)} +${(Number(amount) / SOL).toFixed(3)} SOL`);
    }

    // --- fresh momentum entries ---------------------------------------------
    const mainSlots = MAX_MAIN_POSITIONS - openMain;
    if (mainSlots > 0) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (state.positions.has(mint) || state.pending.has(mint)) continue;
        if (cooldownUntil.has(mint) && slot < (cooldownUntil.get(mint) ?? 0)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.createdSlot === null) continue;
        if (slot - t.createdSlot < MIN_AGE_SLOTS) continue;
        if (t.trades.length < MIN_BUYS) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
        const stats = windowStats(t, slot - ENTRY_WINDOW_SLOTS);
        if (stats.buys < MIN_BUYS || stats.buyers < MIN_BUYERS) continue;
        if (stats.netSol < MIN_NET_SOL) continue;
        if (stats.biggestShare > MAX_BUYER_SHARE) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (t.windowStartPrice <= 0) continue;
        const up = p / t.windowStartPrice - 1;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        if (t.windowHigh > 0 && p < t.windowHigh * NEAR_HIGH) continue;
        // Still climbing: price now at least 2% above where it was 15 slots ago.
        let oldPrice = 0;
        for (const s of t.prices) {
          if (s.slot <= slot - STILL_RISING_SLOTS) oldPrice = s.price;
        }
        if (oldPrice > 0 && p < oldPrice * (1 + STILL_RISING_MIN)) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = BigInt(Math.floor(FIRST_BUY_SOL * SOL));
        if (cap < amount) continue;
        if (free < amount + tx) continue;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        books.set(mint, { entrySlot: slot, peakRatio: 1, entries: 1, lastBuyPrice: p, probe: false });
        console.error(`enter ${mint.slice(0, 8)} up=${(up * 100).toFixed(1)}% net=${stats.netSol.toFixed(2)} SOL rq=${rqSol.toFixed(1)}`);
      }
    }

    // --- guardrail probes: tiny round trips when momentum is quiet ----------
    const needProbes = roundTripped.size < TARGET_DISTINCT_MINTS && probeCount < MAX_PROBES;
    if (needProbes && orders.length < caps.max_orders_per_batch && slot - lastProbeSlot >= PROBE_MIN_GAP_SLOTS) {
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions) {
        // Pick the most liquid curve with fresh buy tape that we have never traded.
        let best: Pubkey | null = null;
        let bestScore = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || boughtSol.has(mint)) continue;
          if (cooldownUntil.has(mint) && slot < (cooldownUntil.get(mint) ?? 0)) continue;
          const rqSol = Number(curve.real_quote_reserves) / SOL;
          if (rqSol < 3 || rqSol > 60) continue;
          const t = tapes.get(mint);
          if (t === undefined) continue;
          const stats = windowStats(t, slot - ENTRY_WINDOW_SLOTS);
          if (stats.buys < 2 || stats.netSol < 0.1) continue;
          const score = stats.netSol * 10 + stats.buys;
          if (score > bestScore) {
            bestScore = score;
            best = mint;
          }
        }
        if (best !== null) {
          const cap = state.maxBuyLamports(best);
          const amount = BigInt(Math.floor(PROBE_SOL * SOL));
          if (cap >= amount && free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
            free -= amount + tx;
            books.set(best, { entrySlot: slot, peakRatio: 1, entries: 1, lastBuyPrice: 0, probe: true });
            lastProbeSlot = slot;
            probeCount += 1;
            console.error(`probe ${best.slice(0, 8)} roundTrips=${roundTripped.size}`);
          }
        }
      }
    }

    // --- probe exits: sell a probe as soon as its buy lands -----------------
    for (const [mint, pos] of state.positions) {
      const book = books.get(mint);
      if (book === undefined || !book.probe) continue;
      if (state.pending.has(mint)) continue; // buy still in flight
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = holdingValueSol(state, mint, pos.token_amount);
      const ratio = costSol > 0 ? valueSol / costSol : 0;
      if (ratio >= 0.97 || slot - book.entrySlot >= 120) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        books.delete(mint);
        cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
        console.error(`probe-exit ${mint.slice(0, 8)} ratio=${ratio.toFixed(3)}`);
      }
    }

    return orders;
  },

  onDone(state) {
    console.error(
      `sharpe-bot done: cash=${Number(state.cash) / SOL} SOL ` +
        `positions=${state.positions.size} roundTrips=${roundTripped.size} probes=${probeCount}`,
    );
  },
});
