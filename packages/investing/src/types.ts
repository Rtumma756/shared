/** Minimal OHLCV bar — the shape every app's Bar already has. */
export interface SharedBar {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Zone = "demand" | "supply" | "mid";
export type Trend = "up" | "down" | "flat";
