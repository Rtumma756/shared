/**
 * Deterministic PRNG (mulberry32) + FNV-1a string hash.
 * Byte-identical to the copies that lived in IndiaInvest (lib/engine.ts)
 * and InvestEasy (lib/data.ts) — same seeds produce the same sequences,
 * so moving to this module changes no number in either app.
 */

/** Deterministic PRNG (mulberry32) so bundled sample data is stable. */
export function seededRand(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
