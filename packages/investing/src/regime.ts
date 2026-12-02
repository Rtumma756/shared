/**
 * Market regime from breadth + average composite score.
 * Thresholds and labels are identical in IndiaInvest and InvestEasy;
 * only the detail sentence differs per app, so apps format that locally
 * and share just the label decision here.
 */
export function regimeLabel(breadth: number, avgScore: number): string {
  if (breadth > 0.55 && avgScore >= 55) return "Risk-on — trending up";
  if (breadth < 0.4 || avgScore < 45) return "Risk-off — defensive";
  return "Mixed / choppy";
}

/** Breadth + average score for a universe of { score, trend } rows. */
export function universeStats(stocks: Array<{ score: number; trend: string }>): {
  breadth: number;
  avgScore: number;
  label: string;
} {
  if (!stocks.length) return { breadth: 0, avgScore: 0, label: "No data" };
  const up = stocks.filter((s) => s.trend === "up").length;
  const breadth = up / stocks.length;
  const avgScore = stocks.reduce((a, s) => a + s.score, 0) / stocks.length;
  return { breadth, avgScore, label: regimeLabel(breadth, avgScore) };
}
