// Solana 1h-bar paper strategy: regime-scaled cross-sectional momentum.
//
// Idea, in one paragraph: over a 72-hour final window with no warm-up, the
// expensive mistakes are (a) sitting in cash through a broad rally, which
// loses to buy-and-hold, and (b) holding a full book through a broad
// sell-off, which also loses to it once fees are counted. So gross exposure
// follows the market regime (median trailing return + breadth across the
// 7-symbol universe), while *which* symbols are held follows volatility-
// normalised multi-horizon momentum. Rebalances run every 12 bars (first at bar 8, gross-capped until bar 12);
// between
// them, hourly risk exits (volatility stop, trailing stop, time stop,
// regime crash) can cut a position. Everything is decided from closes up
// to and including the current bar; orders fill at the next open under the
// harness's 1-bar latency, so there is no lookahead. Deterministic: no
// clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 8; // seq 8, 20, 32, ... : 8 bars of history before first risk
const MAX_NAMES = 3; // satellite names on top of the equal-weight core
const CORE_FRACTION = 0.35; // share of gross held as an equal-weight core
const NAME_CAP = 0.24; // below the harness 25% weight cap, with headroom
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 700; // exits should not be refused on a gap
const MIN_TRADE_FRACTION = 0.035; // ignore rebalances smaller than 3.5% of equity

interface Track {
  closes: number[]; // log close relative to first close (scale-free)
  entrySeq: number; // seq the current position was first seen (-1 = flat)
  entryLog: number; // log close when first seen (~fill open)
  peakLog: number; // best log close since entry
  cooldownUntil: number; // seq before which a stopped name is not re-bought
  probeUntil: number; // seq at which a min-trades probe must be sold (-1 = none)
  lastLog: number; // log of the last raw close seen (for relative closes)
}

const tracks = new Map<string, Track>();
let filledTrades = 0;
let pendingBuys: Map<string, number> | null = null; // target weights, next bar

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], entrySeq: -1, entryLog: 0, peakLog: 0, cooldownUntil: -1, probeUntil: -1, lastLog: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

/** Trailing log return over `bars`, or null without enough history. */
function ret(t: Track, bars: number): number | null {
  const n = t.closes.length;
  if (n <= bars) return null;
  return t.closes[n - 1] - t.closes[n - 1 - bars];
}

/** Hourly log-return volatility over the last up-to-24 bars, floored. */
function vol(t: Track): number {
  const c = t.closes;
  const from = Math.max(1, c.length - 24);
  if (c.length - from < 3) return 0.008;
  let mean = 0;
  const diffs: number[] = [];
  for (let i = from; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    diffs.push(d);
    mean += d;
  }
  mean /= diffs.length;
  let v = 0;
  for (const d of diffs) v += (d - mean) * (d - mean);
  return Math.max(0.0025, Math.sqrt(v / diffs.length));
}

/** EMA of log closes with the given span, over whatever history exists. */
function ema(t: Track, span: number): number {
  const k = 2 / (span + 1);
  let e = t.closes[0];
  for (let i = 1; i < t.closes.length; i++) e += k * (t.closes[i] - e);
  return e;
}

interface Signal {
  symbol: string;
  score: number; // vol-normalised momentum
  ret6: number;
  ret12: number;
}

function signals(state: BarsState): Signal[] {
  const out: Signal[] = [];
  for (const { symbol } of state.hello.symbols) {
    const t = track(symbol);
    if (t.closes.length < 4 || state.close(symbol) === null) continue;
    const r3 = ret(t, 3) ?? 0;
    const r6 = ret(t, 6);
    const r12 = ret(t, 12);
    const r24 = ret(t, 24);
    const trend = ema(t, 6) - ema(t, 18); // fast-vs-slow drift, log points
    // Only horizons that actually exist enter the blend, renormalised:
    // a missing 24-bar return is unknown, not a copy of the 3-bar one.
    const parts: [number, number][] = [[0.18, r3]];
    if (r6 !== null) parts.push([0.34, r6]);
    if (r12 !== null) parts.push([0.30, r12]);
    if (r24 !== null) parts.push([0.18, r24]);
    const wSum = parts.reduce((a, [w]) => a + w, 0);
    const raw = parts.reduce((a, [w, r]) => a + w * r, 0) / wSum + 1.6 * trend;
    out.push({ symbol, score: raw / (vol(t) * 4), ret6: r6 ?? r3, ret12: r12 ?? r6 ?? r3 });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/** Gross exposure target from the market regime: median drift + breadth. */
function regimeGross(sigs: Signal[]): number {
  if (sigs.length === 0) return 0;
  const r12 = sigs.map((s) => s.ret12).sort((a, b) => a - b);
  const median = r12[Math.floor(r12.length / 2)];
  const breadth = sigs.filter((s) => s.ret6 > 0).length / sigs.length;
  if (median > 0.008 && breadth >= 0.55) return 0.96; // broad rally: match/beat hold
  if (median > 0.001) return 0.70;
  if (median > -0.014) return 0.30; // driftless: leaders only, small
  return 0.08; // broad sell-off: token size, only names still rising alone
}

/** Target weights (fraction of equity) for the next rebalance. */
function targetWeights(state: BarsState, sigs: Signal[]): Map<string, number> {
  // The first rebalance runs on 8 bars of history: cap gross until the
  // 12-bar horizon exists, however strong the opening move looks.
  const gross = Math.min(regimeGross(sigs), state.seq < 12 ? 0.40 : 1);
  const strong = gross >= 0.65;
  const picked: Signal[] = [];
  for (const s of sigs) {
    if (picked.length >= MAX_NAMES) break;
    if (state.seq < track(s.symbol).cooldownUntil) continue;
    // In a strong regime a near-flat name still beats cash vs buy-and-hold;
    // in a weak one, demand a genuinely rising name.
    const ok = strong ? s.score > -0.25 : s.score > 0.9 && s.ret6 > 0;
    if (ok) picked.push(s);
  }
  const weights = new Map<string, number>();
  if (gross === 0) return weights;
  // Core-satellite: an equal-weight core across the universe (only when
  // gross is meaningful) keeps the book close to buy-and-hold in a broad
  // move; the satellite concentrates the rest on the momentum leaders.
  const useCore = gross >= 0.30;
  if (useCore) {
    for (const { symbol } of state.hello.symbols) {
      weights.set(symbol, (gross * CORE_FRACTION) / state.hello.symbols.length);
    }
  }
  if (picked.length === 0) return weights;
  const satellite = useCore ? gross * (1 - CORE_FRACTION) : gross;
  const raw = picked.map((s) => Math.exp(Math.max(-1, Math.min(1.5, s.score)) * 0.55));
  const total = raw.reduce((a, b) => a + b, 0);
  let assigned = [...weights.values()].reduce((a, b) => a + b, 0);
  picked.forEach((s, i) => {
    const w = Math.min(NAME_CAP, (weights.get(s.symbol) ?? 0) + (satellite * raw[i]) / total);
    assigned += w - (weights.get(s.symbol) ?? 0);
    weights.set(s.symbol, w);
  });
  // Hand the capped remainder to names still under the cap, best first.
  let leftover = gross - assigned;
  for (const s of picked) {
    if (leftover <= 0.001) break;
    const room = NAME_CAP - (weights.get(s.symbol) ?? 0);
    const add = Math.min(room, leftover);
    weights.set(s.symbol, (weights.get(s.symbol) ?? 0) + add);
    leftover -= add;
  }
  return weights;
}

function currentWeight(state: BarsState, symbol: string): number {
  const p = state.positions.get(symbol);
  if (!p || state.equity === 0n) return 0;
  return Number(state.value(symbol, p.qty)) / Number(state.equity);
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const p = state.positions.get(symbol);
  if (!p || p.qty === 0n) return null;
  return { side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

/** Hourly risk exits. Returns sells; a stopped name cools down for 6 bars. */
function riskExits(state: BarsState, sigs: Signal[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const r6 = sigs.map((s) => s.ret6).sort((a, b) => a - b);
  const median6 = r6.length ? r6[Math.floor(r6.length / 2)] : 0;
  for (const [symbol] of state.positions) {
    const t = track(symbol);
    if (t.entrySeq < 0 || t.closes.length === 0) continue;
    const now = t.closes[t.closes.length - 1];
    const gain = now - t.entryLog;
    const held = state.seq - t.entrySeq;
    const stop = Math.max(0.026, 4.2 * vol(t)); // ~2.6%-4.2% adverse move
    const trailing = t.peakLog - t.entryLog > 0.03 && now < t.peakLog - Math.max(0.018, 2.6 * vol(t));
    const timeStop = (held >= 30 && gain < 0.004) || held >= 48;
    const probeDone = t.probeUntil >= 0 && state.seq >= t.probeUntil;
    const crash = median6 < -0.028 && gain < 0.01;
    if (gain < -stop || trailing || timeStop || probeDone || crash) {
      const o = sellAll(state, symbol);
      if (o) {
        orders.push(o);
        if (gain < -stop || crash) t.cooldownUntil = state.seq + 6;
        t.probeUntil = -1;
      }
    }
  }
  return orders;
}

/** Buys that move current weights up toward `target`, cash permitting. */
function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const ranked = [...target.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, w] of ranked) {
    const gap = w - currentWeight(state, symbol);
    if (gap < MIN_TRADE_FRACTION) continue;
    if (state.seq < track(symbol).cooldownUntil) continue;
    let notional = BigInt(Math.floor(gap * Number(state.equity)));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    // Keep modelled price impact small: shrink until under ~60 bps.
    const impact = state.impactBps(symbol, notional);
    if (impact !== null && impact > 60n && notional > 0n) {
      notional = (notional * 60n) / impact;
    }
    if (notional < minNotional || notional <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cash -= notional;
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;

    // Record closes (log, relative) and maintain per-position tracking.
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      const bar = state.latest.get(symbol);
      if (bar && bar.t === batch.t) {
        const logClose = Math.log(Number(BigInt(bar.c)));
        if (t.closes.length === 0) t.closes.push(0);
        else t.closes.push(t.closes[t.closes.length - 1] + (logClose - t.lastLog));
        t.lastLog = logClose;
      }
      const held = state.positions.has(symbol);
      if (held && t.entrySeq < 0 && t.closes.length > 0) {
        t.entrySeq = state.seq;
        t.entryLog = t.closes[t.closes.length - 1];
        t.peakLog = t.entryLog;
      } else if (held && t.closes.length > 0) {
        t.peakLog = Math.max(t.peakLog, t.closes[t.closes.length - 1]);
      } else if (!held) {
        t.entrySeq = -1;
      }
    }

    if (state.warmingUp) return [];
    const sigs = signals(state);

    // Risk exits first; if anything is being sold, buys wait a bar so the
    // proceeds are actually in cash (the harness never funds same-bar buys).
    const exits = riskExits(state, sigs);
    if (exits.length > 0) {
      pendingBuys = null;
      return exits;
    }

    // Execute buys queued by yesterday's rebalance sells.
    if (pendingBuys) {
      const target = pendingBuys;
      pendingBuys = null;
      return buysToward(state, target);
    }

    const isRebalance = state.seq >= FIRST_REBALANCE && (state.seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    if (isRebalance) {
      const target = targetWeights(state, sigs);
      const sells: OrderInput[] = [];
      for (const [symbol, p] of state.positions) {
        const want = target.get(symbol) ?? 0;
        const have = currentWeight(state, symbol);
        if (want === 0) {
          const o = sellAll(state, symbol);
          if (o) sells.push(o);
        } else if (have - want > 0.07) {
          // Trim an overweight name back toward target (partial sell).
          const frac = (have - want) / have;
          const qty = (p.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
          if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
      if (sells.length > 0) {
        pendingBuys = target;
        return sells;
      }
      const buys = buysToward(state, target);
      if (buys.length > 0) return buys;
    }

    // Guardrail insurance: at least 8 filled trades. If the regime kept us
    // in cash and the count is short late in the window, run two small
    // 6-bar probes in the least-bad names (tight size, time exit above).
    if (state.seq >= 36 && state.seq % 12 === 0 && filledTrades < 8 && state.positions.size === 0) {
      const probe = new Map<string, number>();
      for (const s of sigs.slice(0, 2)) {
        probe.set(s.symbol, 0.04);
        track(s.symbol).probeUntil = state.seq + 6;
      }
      if (probe.size > 0) return buysToward(state, probe);
    }
    return [];
  },
});
