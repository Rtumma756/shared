/**
 * Technical indicators — verbatim from IndiaInvest (lib/engine.ts),
 * where they are proven on real bars. InvestEasy does not compute these
 * yet (its bundled scores are seeded); they live here so any app that
 * needs them uses the one implementation.
 */
import type { SharedBar } from "./types";

export function sma(values: number[], period: number): number {
  if (values.length < period) return values[values.length - 1] ?? 0;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

export function rsi(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d;
    else losses -= d;
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return Math.round((100 - 100 / (1 + rs)) * 10) / 10;
}

export function atr(bars: SharedBar[], period = 14): number {
  if (bars.length < 2) return 0;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    const pc = bars[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

export function pctChange(closes: number[], days: number): number {
  if (closes.length <= days) return 0;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - days];
  return ((now - then) / then) * 100;
}
