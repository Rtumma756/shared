/**
 * @shared/investing — the shared investing engine (v0.1.0).
 *
 * Pure functions only: PRNG + hash, indicators, scoring/zones/R:R,
 * regime labels. No DOM, no network, no keys, no app state.
 *
 * Consumed by InvestEasy (vendored via scripts/sync.mjs). IndiaInvest
 * and Pilotfolio still carry their own live copies — migrating them to
 * this package is follow-up work, flagged in the shared README; nothing
 * in those apps was touched for this extraction.
 */
export { seededRand, hashSeed } from "./prng";
export { sma, rsi, atr, pctChange } from "./indicators";
export {
  MIN_RR_DEFAULT,
  MAX_RISK_PER_TRADE_PCT,
  SCORE_WEIGHTS,
  compositeScore,
  zoneLabel,
  rrLevels,
  computeZones,
} from "./scoring";
export { regimeLabel, universeStats } from "./regime";
export type { SharedBar, Zone, Trend } from "./types";
