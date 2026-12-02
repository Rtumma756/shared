/**
 * Scoring, zones, and R:R trade levels — the overlap between IndiaInvest
 * and InvestEasy, extracted verbatim.
 *
 * - Composite weights (momentum 30 / value 20 / quality 20 / S&D 30) are
 *   the same formula in IndiaInvest scoreStock/buildSampleStocks and in
 *   InvestEasy buildStocks.
 * - zoneLabel is the same price-vs-zones test in both apps.
 * - rrLevels is the same entry/stop/target math in both apps'
 *   todaysSignals (entry = price; stop = 1.5% below the demand-zone low;
 *   target = entry + risk × minRR; R:R rounded to 1dp). The 0.01 risk
 *   floor is IndiaInvest's guard against a zero-width zone; InvestEasy's
 *   live risks are dollars wide, so it never triggers there.
 * - computeZones is IndiaInvest's impulse-base zone method. InvestEasy
 *   deliberately does NOT use it: its zones come from the window low/high
 *   of its own ~62 daily bars plus a BOS gate (see deriveZones in
 *   InvestEasy lib/data.ts). The two zone methods are different and both
 *   stay as they are — do not "unify" them by deleting one.
 */
import type { SharedBar, Zone } from "./types";

export const MIN_RR_DEFAULT = 2.5;
export const MAX_RISK_PER_TRADE_PCT = 1.0;

/** Composite-score weights, shared by both apps' rankings. */
export const SCORE_WEIGHTS = { momentum: 0.3, value: 0.2, quality: 0.2, sdSetup: 0.3 } as const;

export function compositeScore(momentum: number, value: number, quality: number, sdSetup: number): number {
  return Math.round(
    momentum * SCORE_WEIGHTS.momentum +
      value * SCORE_WEIGHTS.value +
      quality * SCORE_WEIGHTS.quality +
      sdSetup * SCORE_WEIGHTS.sdSetup,
  );
}

export function zoneLabel(price: number, demandHigh: number, supplyLow: number): Zone {
  return price <= demandHigh ? "demand" : price >= supplyLow ? "supply" : "mid";
}

/** Entry / stop / target / R:R for a demand-zone long. R:R is exactly minRR by construction. */
export function rrLevels(
  price: number,
  demandLow: number,
  minRR = MIN_RR_DEFAULT,
): { entry: number; stop: number; target: number; rr: number } {
  const entry = Math.round(price * 100) / 100;
  const stop = Math.round(demandLow * 0.985 * 100) / 100;
  const risk = Math.max(0.01, entry - stop);
  const target = Math.round((entry + risk * minRR) * 100) / 100;
  const rr = Math.round(((target - entry) / risk) * 10) / 10;
  return { entry, stop, target, rr };
}

/**
 * Demand zone = base of the strongest up-impulse in the lookback;
 * supply zone = base of the strongest down-impulse.
 * (IndiaInvest's method, verbatim.)
 */
export function computeZones(
  bars: SharedBar[],
  lookback = 60,
): { demandLow: number; demandHigh: number; supplyLow: number; supplyHigh: number } {
  const price = bars[bars.length - 1]?.close ?? 0;
  const slice = bars.slice(-lookback);
  let bestUp = 0;
  let upIdx = -1;
  let bestDown = 0;
  let downIdx = -1;
  for (let i = 1; i < slice.length; i++) {
    const move = (slice[i].close - slice[i - 1].close) / slice[i - 1].close;
    if (move > bestUp) {
      bestUp = move;
      upIdx = i;
    }
    if (-move > bestDown) {
      bestDown = -move;
      downIdx = i;
    }
  }
  const dLow = upIdx > 0 ? Math.min(slice[upIdx - 1].low, slice[upIdx].low) : price * 0.92;
  const dHigh = upIdx > 0 ? Math.max(slice[upIdx - 1].high, slice[upIdx].open) : price * 0.95;
  const sLow = downIdx > 0 ? Math.min(slice[downIdx - 1].low, slice[downIdx].open) : price * 1.05;
  const sHigh = downIdx > 0 ? Math.max(slice[downIdx - 1].high, slice[downIdx].high) : price * 1.09;
  return {
    demandLow: Math.round(dLow * 100) / 100,
    demandHigh: Math.round(dHigh * 100) / 100,
    supplyLow: Math.round(sLow * 100) / 100,
    supplyHigh: Math.round(sHigh * 100) / 100,
  };
}
