// Washout-and-Weather v2 — Solana hourly bars (agent-fun/bars-replay/v1).
//
// Two sleeves, cash by default, long-only, max 25% weight per symbol:
//  1. Washout sleeve: buy a sharp 6-12h dip (-2.8% or deeper) once the fall
//     stabilises, harvest at +3.2%, stop at -4.5%, time-stop after 28 bars.
//  2. Fair-weather trend sleeve: when breadth is healthy, hold the strongest
//     12-18h momentum names (volatility-adjusted) with a trailing exit.
// Early bars use short-horizon momentum so a trend that starts at bar 0 is
// not missed while waiting for 12h of history. A drawdown governor halves
// size past 12% drawdown and de-risks past 18%. A late-window pacing rule
// guarantees the >=8-trade guardrail without forcing trades early.
// Deterministic: no clock, no environment, no randomness; ties break by
// symbol name. Orders fill next bar open (latency 1), so slippage caps are
// wide enough for hourly gaps but still bound a runaway fill.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

interface Meta {
  since: number; // seq the buy was decided
  sleeve: 'dip' | 'trend' | 'early';
  peak: number; // highest close seen while held (price units)
  halved: boolean;
}

const closes = new Map<string, number[]>();
const meta = new Map<string, Meta>();
const cooldownUntil = new Map<string, number>();
let equityPeak = 0;
let ordersSent = 0;
let deRisked = false;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const info = state.symbols.get(symbol);
  if (!bar || !info) return null;
  return Number(BigInt(bar.c)) / 10 ** info.price_scale;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  return then > 0 ? hist[hist.length - 1] / then - 1 : null;
}

function ema(hist: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = hist[0];
  for (let i = 1; i < hist.length; i++) e = hist[i] * k + e * (1 - k);
  return e;
}

function vol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 3) return 0.01;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) rs.push(Math.log(hist[i] / hist[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

interface Signal {
  symbol: string;
  hist: number[];
  r1: number | null;
  r2: number | null;
  r6: number | null;
  r8: number | null;
  r12: number | null;
  r18: number | null;
  v: number;
  emaFast: number;
  emaSlow: number;
  held: boolean;
}

await runBars({
  onBatch(state: BarsState, batch: { bars: { symbol: string }[] }): OrderInput[] {
    const seq = state.seq;
    const scored = seq - state.warmupBars; // bar index inside the 72h window
    for (const bar of batch.bars) {
      const p = price(state, bar.symbol);
      if (p === null || !(p > 0)) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(p);
      if (hist.length > 96) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    equityPeak = Math.max(equityPeak, equity);
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;

    const signals: Signal[] = [];
    for (const symbol of [...state.symbols.keys()].sort()) {
      const hist = closes.get(symbol) ?? [];
      if (hist.length < 2) continue;
      signals.push({
        symbol,
        hist,
        r1: ret(hist, 1),
        r2: ret(hist, 2),
        r6: ret(hist, 6),
        r8: ret(hist, 8),
        r12: ret(hist, 12),
        r18: ret(hist, 18),
        v: vol(hist, 12),
        emaFast: ema(hist.slice(-24), 6),
        emaSlow: ema(hist.slice(-36), 18),
        held: (state.positions.get(symbol)?.qty ?? 0n) > 0n,
      });
    }
    const r6s = signals.map((s) => s.r6).filter((x): x is number => x !== null);
    const breadth = r6s.length ? r6s.filter((x) => x > 0).length / r6s.length : 0.5;
    const marketR6 = median(r6s);
    const marketR12 = median(signals.map((s) => s.r12).filter((x): x is number => x !== null));

    const orders: OrderInput[] = [];
    const sold = new Set<string>();
    let cashLeft = state.cash;

    const sell = (symbol: string, fraction: number) => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty <= 0n || sold.has(symbol)) return;
      const part = fraction >= 1 ? qty : (qty * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (part <= 0n) return;
      // Skip dust sells below the harness minimum notional.
      if (state.value(symbol, part) < 2_000_000n && fraction < 1) return;
      orders.push({ side: 'sell', symbol, qty: part, max_slippage_bps: 450 });
      ordersSent++;
      if (fraction >= 1) {
        sold.add(symbol);
        meta.delete(symbol);
        cooldownUntil.set(symbol, seq + 8);
      }
    };

    // ---- exits first -------------------------------------------------------
    for (const s of signals) {
      if (!s.held) continue;
      const pos = state.positions.get(s.symbol)!;
      const cur = s.hist[s.hist.length - 1];
      const m = meta.get(s.symbol) ?? { since: seq, sleeve: 'trend' as const, peak: cur, halved: false };
      m.peak = Math.max(m.peak, cur);
      meta.set(s.symbol, m);
      const value = Number(state.value(s.symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const heldBars = seq - m.since;
      const fromPeak = m.peak > 0 ? cur / m.peak - 1 : 0;

      if (drawdown > 0.18 && !deRisked) {
        sell(s.symbol, 0.5);
        continue;
      }
      if (pnl <= -0.045) { sell(s.symbol, 1); continue; } // hard stop
      if (pnl <= -0.03 && breadth < 0.3 && (s.r6 ?? 0) < -0.02) { sell(s.symbol, 1); continue; }
      if (m.sleeve === 'dip' && pnl >= 0.032) { sell(s.symbol, 1); continue; } // harvest bounce
      if (pnl >= 0.07 && !m.halved) { m.halved = true; sell(s.symbol, 0.5); continue; }
      if (pnl >= 0.035 && fromPeak <= -0.022) { sell(s.symbol, 1); continue; } // trailing
      if (heldBars >= 10 && pnl < 0.02 && s.emaFast < s.emaSlow && (s.r6 ?? 0) < -0.02) {
        sell(s.symbol, 1); continue; // trend break
      }
      if (heldBars >= 32 && pnl < 0.015) { sell(s.symbol, 1); continue; } // time stop
      if (heldBars >= 42) { sell(s.symbol, 1); continue; }
    }
    if (drawdown > 0.18) deRisked = true;
    if (drawdown < 0.08) deRisked = false;

    // ---- entries -----------------------------------------------------------
    const heldCount = signals.filter((s) => s.held && !sold.has(s.symbol)).length;
    const sizeScale = drawdown > 0.12 ? 0.5 : 1;
    const canBuy = scored <= 66 && drawdown <= 0.18;

    const buy = (s: Signal, weight: number, sleeve: Meta['sleeve']): boolean => {
      if (orders.length >= 12) return false;
      let amount = BigInt(Math.floor(equity * weight * sizeScale * 1e6));
      const room = state.weightRoom(s.symbol);
      if (amount > room) amount = room;
      const cashCap = (cashLeft * 98n) / 100n;
      if (amount > cashCap) amount = cashCap;
      // Keep modelled price impact under ~55bps: shrink into shallow pools.
      const impact = state.impactBps(s.symbol, amount);
      if (impact !== null && impact > 55n) {
        amount = (amount * 55n) / impact;
      }
      if (amount < 50_000_000n) return false; // under $50 is not worth the fees
      orders.push({ side: 'buy', symbol: s.symbol, notional_quote_units: amount, max_slippage_bps: 320 });
      ordersSent++;
      cashLeft -= amount;
      meta.set(s.symbol, {
        since: seq,
        sleeve,
        peak: s.hist[s.hist.length - 1],
        halved: false,
      });
      return true;
    };

    if (canBuy) {
      const free = signals.filter(
        (s) => !s.held && !sold.has(s.symbol) && seq >= (cooldownUntil.get(s.symbol) ?? 0),
      );
      let slots = 4 - heldCount;

      // Early window: short-horizon momentum while 12h history builds.
      if (scored >= 2 && scored < 10 && slots > 0) {
        const early = free
          .filter((s) => (s.r2 ?? 0) >= 0.015 && (s.r1 ?? 0) > -0.004 && breadth >= 0.45)
          .sort((a, b) => (b.r2 ?? 0) / b.v - (a.r2 ?? 0) / a.v || a.symbol.localeCompare(b.symbol));
        for (const s of early.slice(0, Math.min(2, slots))) {
          if (buy(s, 0.17, 'early')) slots--;
        }
      }

      // Washout sleeve: deep dip, fall stabilising (not still in free-fall).
      if (slots > 0) {
        const dips = free
          .filter((s) => {
            const deep =
              (s.r6 !== null && s.r6 <= -0.032) ||
              (s.r8 !== null && s.r8 <= -0.04) ||
              (s.r12 !== null && s.r12 <= -0.055);
            const stabilising = (s.r1 ?? 0) > -0.008 && (s.r2 ?? 0) > -0.012 && (marketR12 > -0.08 || (s.r1 ?? 0) > 0.005);
            const notBroken = (s.r12 ?? 0) > -0.14; // avoid a collapsing asset
            return deep && stabilising && notBroken && !meta.has(s.symbol);
          })
          .sort((a, b) => (a.r6 ?? 0) - (b.r6 ?? 0) || a.symbol.localeCompare(b.symbol));
        for (const s of dips.slice(0, Math.min(2, slots))) {
          if (buy(s, 0.24, 'dip')) slots--;
        }
      }

      // Fair-weather trend sleeve: strongest vol-adjusted momentum, healthy breadth.
      if (slots > 0 && breadth >= 0.5 && marketR6 > -0.01) {
        const trend = free
          .filter(
            (s) =>
              !meta.has(s.symbol) &&
              ((s.r12 !== null && s.r12 >= 0.03) || (s.r18 !== null && s.r18 >= 0.04)) &&
              (s.r6 ?? 0) > 0 &&
              s.emaFast > s.emaSlow,
          )
          .sort(
            (a, b) =>
              ((b.r12 ?? b.r18 ?? 0) / (b.v * Math.sqrt(12))) -
                ((a.r12 ?? a.r18 ?? 0) / (a.v * Math.sqrt(12))) ||
              a.symbol.localeCompare(b.symbol),
          );
        const strongMarket = marketR12 >= 0.02 && breadth >= 0.65;
        for (const s of trend.slice(0, Math.min(strongMarket ? 4 : 3, slots))) {
          if (buy(s, strongMarket ? 0.24 : 0.22, 'trend')) slots--;
        }
      }

      // Guardrail pacing: guarantee >=8 trades by the late window. If every
      // slot is occupied by a flat position, rotate one out to free a slot.
      if (slots <= 0 && scored >= 52 && ordersSent < 8) {
        const stuck = signals.find((s) => s.held && !sold.has(s.symbol));
        if (stuck) sell(stuck.symbol, 1);
      }
      if (slots > 0 && ((scored >= 40 && ordersSent < 6) || (scored >= 54 && ordersSent < 8))) {
        const pacing = free
          .filter((s) => !meta.has(s.symbol))
          .sort(
            (a, b) =>
              Math.abs(b.r6 ?? 0) / b.v - Math.abs(a.r6 ?? 0) / a.v ||
              a.symbol.localeCompare(b.symbol),
          );
        for (const s of pacing.slice(0, Math.min(2, slots))) {
          if (ordersSent >= 9) break;
          if (buy(s, 0.13, (s.r6 ?? 0) < 0 ? 'dip' : 'trend')) slots--;
        }
      }
    }

    return orders.slice(0, 16);
  },
});
