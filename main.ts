// Pump.fun Sharpe Sprint — cleanest paper bot.
//
// Paper money only: this bot trades on the house replay, never real funds, no
// wallet signing of trades, no real orders, no exchange API keys. It runs as
// `node /bot/main.ts` on Node 22 (types stripped, no build, no install).
//
// Idea: hourly Sharpe rewards STEADY controlled gains, not moonshots. The bot
// runs two small sleeves plus guardrail probes, and cuts every loser fast:
//   - SNIPER sleeve (up to 3 coins): catch a launch in its first slots, but
//     only a clean one — the creator has not sold, the creator's own buy is
//     modest, only a handful of other wallets piled in (a launch bundled by
//     many wallets is a dump waiting to happen), some real SOL is already in
//     the curve, and the price has not already run away. Take profit at +12%,
//     stop loss at -8%, never hold past 20 slots, and leave at once if the
//     creator sells while we hold.
//   - MOMENTUM sleeve (up to 2 coins): a curve that survived its launch and
//     keeps grinding up — 60 slots of tape with several distinct buyers, net
//     SOL flowing in, price rising and still climbing near its window high.
//     Small first buy, one add into strength, trailing stop once it is up,
//     and hold on when real SOL nears completion size.
//   - GUARDRAIL probes: the entry needs a round trip of at least 0.01 SOL on
//     at least 20 distinct mints. When the sleeves are quiet, the bot opens
//     tiny 0.02 SOL probe round trips on liquid curves and sells them as soon
//     as they land, so the guardrail is met even on a quiet window.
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

// ---- sniper sleeve ---------------------------------------------------------
const SNIPER_MAX_AGE = 5; // slots after CreateEvent in which a first buy may be decided
const SNIPER_STAKE_SOL = 0.05; // aim per coin (still capped at 1% of real SOL)
const SNIPER_MIN_BUY_SOL = 0.01; // smallest buy worth the tx fee (and the guardrail floor)
const SNIPER_MAX_CREATOR_BUY_SOL = 2.5; // creator's own early buys, at most
const SNIPER_MAX_BUYERS = 5; // distinct non-creator buyers, at most (avoid bundled launches)
const SNIPER_MIN_BUYERS = 1; // ... and at least one other buyer
const SNIPER_MIN_RQ_SOL = 0.3; // real SOL at decision, at least
const SNIPER_MAX_RQ_SOL = 25; // ... and at most
const SNIPER_MIN_NET_SOL = 0.05; // net SOL flowing in since launch, at least
const SNIPER_MAX_RUNUP = 0.4; // price now at most +40% over the create price
const SNIPER_TP = 1.12; // take profit at +12%
const SNIPER_SL = 0.92; // stop loss at -8%
const SNIPER_MAX_HOLD = 20; // slots
const SNIPER_FADE_SOL = -0.5; // exit when net SOL over the last 10 slots falls below this
const MAX_SNIPER_POSITIONS = 3;

// ---- momentum sleeve -------------------------------------------------------
const ENTRY_WINDOW_SLOTS = 60; // tape lookback for the entry signal
const MIN_AGE_SLOTS = 60; // slots after CreateEvent before an entry is allowed
const MIN_BUYS = 8; // buy trades inside the window
const MIN_BUYERS = 6; // distinct buying wallets inside the window
const MIN_NET_SOL = 2.0; // net SOL flowing in over the window
const MIN_PRICE_UP = 0.1; // price now vs window start, at least +10%
const MAX_PRICE_UP = 0.8; // at most +80% inside one window (skip verticals)
const NEAR_HIGH = 0.95; // price now at least 95% of the window high
const STILL_RISING_SLOTS = 30; // price must still be climbing over this span
const STILL_RISING_MIN = 0.03; // ... by at least +3%
const MIN_RQ_SOL = 5; // curve real SOL at entry, at least 5 SOL
const MAX_RQ_SOL = 80; // ... and at most 80 SOL (skip the crowded giants)
const MAX_BUYER_SHARE = 0.5; // largest single buyer at most 50% of window buys
const FIRST_BUY_SOL = 0.08;
const ADD_SOL = 0.04;
const MAX_STAKE_SOL = 0.12;
const ADD_STEP = 0.1; // add only 10% above the last buy's price
const STOP_LOSS = 0.9; // sell when value falls to 90% of cost
const TRAIL_ARM = 1.15; // trailing stop arms once value reaches 115% of cost
const TRAIL_DROP = 0.12; // ... then sell on a 12% fall from the peak
const MAX_HOLD_SLOTS = 3000; // time limit on a position
const FADE_NET_SOL = -2.0; // sell when net SOL over the window falls below -2
const RIDE_RQ_SOL = 30; // hold on (no trail/fade exit) once real SOL passes this: completion is near
const MAX_MAIN_POSITIONS = 2; // momentum slots

// ---- shared ----------------------------------------------------------------
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10_000;
const COOLDOWN_SLOTS = 60; // wait after an exit before re-entering a mint
const PROBE_SOL = 0.02;
const PROBE_MIN_GAP_SLOTS = 150;
const MAX_PROBES = 30;
const TARGET_DISTINCT_MINTS = 30; // aim above the 20-mint guardrail

// ---- per-curve tape ---------------------------------------------------------
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CurveTape {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  creatorBuySol: number;
  creatorSold: boolean;
  trades: TapeTrade[];
  /** Price samples taken when a trade arrived, {slot, price}; pruned to the window. */
  prices: { slot: number; price: number }[];
  /** Highest price seen inside the current entry window. */
  windowHigh: number;
  /** Price at the start of the current entry window. */
  windowStartPrice: number;
  windowStartSlot: number;
}

type Sleeve = 'sniper' | 'momentum' | 'probe';

interface PositionBook {
  entrySlot: number;
  peakRatio: number; // best value/cost seen
  entries: number; // buys taken on this mint
  lastBuyPrice: number;
  sleeve: Sleeve;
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
    t = {
      createdSlot: null,
      creator: null,
      createPrice: 0,
      creatorBuySol: 0,
      creatorSold: false,
      trades: [],
      prices: [],
      windowHigh: 0,
      windowStartPrice: 0,
      windowStartSlot: -1,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Window stats for one curve: buys, distinct buyers, net SOL, biggest buyer share. */
function windowStats(
  t: CurveTape,
  sinceSlot: number,
): { buys: number; buyers: number; netSol: number; biggestShare: number; distinctBuyers: number } {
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
      if (tr.user !== t.creator) {
        buyers.add(tr.user);
        perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
      }
    }
    netSol += tr.buy ? tr.sol : -tr.sol;
  }
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  return { buys, buyers: buyers.size, netSol, biggestShare: buySol > 0 ? biggest / buySol : 1, distinctBuyers: buyers.size };
}

/** Value of a holding in SOL at the curve's latest price. */
function holdingValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return Number(tokens) * priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
}

function closePosition(
  orders: OrderInput[],
  state: BotState,
  mint: Pubkey,
  pos: { token_amount: bigint },
  reason: string,
  ratio: number,
  held: number,
): void {
  orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
  books.delete(mint);
  cooldownUntil.set(mint, state.slot + COOLDOWN_SLOTS);
  console.error(`exit ${mint.slice(0, 8)} ${reason} ratio=${ratio.toFixed(3)} held=${held}`);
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

    // --- fold this batch's events into the tapes ---------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint);
        if (t.createdSlot === null) {
          t.createdSlot = e.slot;
          t.creator = e.creator;
          t.createPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        }
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint);
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user });
        if (t.creator !== null && e.user === t.creator) {
          if (e.is_buy) t.creatorBuySol += Number(BigInt(e.sol_amount)) / SOL;
          else t.creatorSold = true;
        }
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
    for (const [mint] of state.positions) {
      if ((boughtSol.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
    }

    // --- exits first ----------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      const book = books.get(mint);
      if (book === undefined) continue; // position we did not open (should not happen)
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = holdingValueSol(state, mint, pos.token_amount);
      if (valueSol <= 0 || costSol <= 0) continue;
      const ratio = valueSol / costSol;
      if (ratio > book.peakRatio) book.peakRatio = ratio;
      const held = slot - book.entrySlot;
      if (book.sleeve === 'sniper') {
        const t = tapes.get(mint);
        const stats = t === undefined ? null : windowStats(t, slot - 10);
        let reason: string | null = null;
        if (ratio >= SNIPER_TP) reason = 'sniper-tp';
        else if (ratio <= SNIPER_SL) reason = 'sniper-sl';
        else if (t !== undefined && t.creatorSold) reason = 'creator-sold';
        else if (stats !== null && stats.netSol <= SNIPER_FADE_SOL) reason = 'sniper-fade';
        else if (held >= SNIPER_MAX_HOLD) reason = 'sniper-time';
        if (reason !== null) closePosition(orders, state, mint, pos, reason, ratio, held);
        continue;
      }
      if (book.sleeve === 'probe') {
        if (state.pending.has(mint)) continue; // buy still in flight
        if (ratio >= 0.97 || held >= 120) closePosition(orders, state, mint, pos, 'probe-exit', ratio, held);
        continue;
      }
      // momentum sleeve
      const t = tapes.get(mint);
      const stats = t === undefined ? null : windowStats(t, slot - ENTRY_WINDOW_SLOTS);
      const curve = state.curves.get(mint);
      const rqSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL;
      const riding = rqSol >= RIDE_RQ_SOL; // near completion: let it run
      let reason: string | null = null;
      if (ratio <= STOP_LOSS) reason = 'stop-loss';
      else if (!riding && book.peakRatio >= TRAIL_ARM && ratio <= book.peakRatio * (1 - TRAIL_DROP)) reason = 'trailing-stop';
      else if (!riding && stats !== null && stats.netSol <= FADE_NET_SOL) reason = 'fade';
      else if (held >= MAX_HOLD_SLOTS && ratio < 0.98) reason = 'time-limit';
      if (reason !== null) closePosition(orders, state, mint, pos, reason, ratio, held);
    }

    const openSniper = [...books.values()].filter((b) => b.sleeve === 'sniper').length;
    const openMain = [...books.values()].filter((b) => b.sleeve === 'momentum').length;
    const buysSent = () => orders.filter((o) => o.side === 'buy').length;

    // --- pyramid into strength on open momentum positions -------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const book = books.get(mint);
      if (book === undefined || book.sleeve !== 'momentum') continue;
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

    // --- sniper entries: clean launches in their first slots -----------------
    if (openSniper < MAX_SNIPER_POSITIONS) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (state.positions.has(mint) || books.has(mint)) continue;
        if (cooldownUntil.has(mint) && slot < (cooldownUntil.get(mint) ?? 0)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint);
        if (t === undefined || t.createdSlot === null) continue;
        const age = slot - t.createdSlot;
        if (age < 0 || age > SNIPER_MAX_AGE) continue;
        if (t.creatorSold) continue;
        if (t.creatorBuySol > SNIPER_MAX_CREATOR_BUY_SOL) continue;
        const stats = windowStats(t, t.createdSlot);
        if (stats.distinctBuyers < SNIPER_MIN_BUYERS || stats.distinctBuyers > SNIPER_MAX_BUYERS) continue;
        if (stats.netSol < SNIPER_MIN_NET_SOL) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < SNIPER_MIN_RQ_SOL || rqSol > SNIPER_MAX_RQ_SOL) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (t.createPrice > 0) {
          const runup = p / t.createPrice - 1;
          if (runup > SNIPER_MAX_RUNUP || runup < -0.1) continue;
        }
        const cap = state.maxBuyLamports(mint);
        const minBuy = BigInt(Math.floor(SNIPER_MIN_BUY_SOL * SOL));
        if (cap < minBuy) continue;
        const amount = cap < BigInt(Math.floor(SNIPER_STAKE_SOL * SOL)) ? cap : BigInt(Math.floor(SNIPER_STAKE_SOL * SOL));
        if (free < amount + tx) continue;
        if (state.committedPositionCount() + buysSent() >= caps.max_open_positions) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        books.set(mint, { entrySlot: slot, peakRatio: 1, entries: 1, lastBuyPrice: p, sleeve: 'sniper' });
        console.error(`snipe ${mint.slice(0, 8)} age=${age} buyers=${stats.distinctBuyers} net=${stats.netSol.toFixed(2)} rq=${rqSol.toFixed(1)}`);
      }
    }

    // --- momentum entries -----------------------------------------------------
    if (openMain < MAX_MAIN_POSITIONS) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (state.positions.has(mint) || books.has(mint)) continue;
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
        // Still climbing: price now at least 3% above where it was 30 slots ago.
        let oldPrice = 0;
        for (const s of t.prices) {
          if (s.slot <= slot - STILL_RISING_SLOTS) oldPrice = s.price;
        }
        if (oldPrice > 0 && p < oldPrice * (1 + STILL_RISING_MIN)) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = BigInt(Math.floor(FIRST_BUY_SOL * SOL));
        if (cap < amount) continue;
        if (free < amount + tx) continue;
        if (state.committedPositionCount() + buysSent() >= caps.max_open_positions) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        free -= amount + tx;
        books.set(mint, { entrySlot: slot, peakRatio: 1, entries: 1, lastBuyPrice: p, sleeve: 'momentum' });
        console.error(`enter ${mint.slice(0, 8)} up=${(up * 100).toFixed(1)}% net=${stats.netSol.toFixed(2)} SOL rq=${rqSol.toFixed(1)}`);
      }
    }

    // --- guardrail probes: tiny round trips when the sleeves are quiet --------
    const needProbes = roundTripped.size < TARGET_DISTINCT_MINTS && probeCount < MAX_PROBES;
    if (needProbes && orders.length < caps.max_orders_per_batch && slot - lastProbeSlot >= PROBE_MIN_GAP_SLOTS) {
      if (state.committedPositionCount() + buysSent() < caps.max_open_positions) {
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
            books.set(best, { entrySlot: slot, peakRatio: 1, entries: 1, lastBuyPrice: 0, sleeve: 'probe' });
            lastProbeSlot = slot;
            probeCount += 1;
            console.error(`probe ${best.slice(0, 8)} roundTrips=${roundTripped.size}`);
          }
        }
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
