/**
 * The Proving Cohort's only source of randomness: a seeded mulberry32 generator.
 *
 * Math.random() would make the cohort different on every run; this one is fixed by its seed, so the plan (arrival
 * days, reviewer scripts, planted-effect slots) is the same on every machine. It is a small, well-known 32-bit
 * generator: good enough to shuffle 35 builders, and not for anything that needs unpredictability.
 */

export interface Prng {
  /** Next value in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max], both inclusive. */
  int(min: number, max: number): number;
  /** True with probability `p` (0 never, 1 always). */
  chance(p: number): boolean;
  /** One element of a non-empty list. */
  pick<T>(items: readonly T[]): T;
  /** A new array with the same elements in a seeded order (Fisher-Yates); the input is not modified. */
  shuffle<T>(items: readonly T[]): T[];
  /** `count` distinct integers from [min, max], ascending. Returns fewer when the range is smaller than `count`. */
  distinctInts(count: number, min: number, max: number): number[];
}

/** Seeds are reduced to an unsigned 32-bit integer, so 7, 7.9 and 7 + 2^32 name the same sequence. */
export function normalizeSeed(seed: number): number {
  return Number.isFinite(seed) ? Math.trunc(seed) >>> 0 : 0;
}

export function createPrng(seed: number): Prng {
  let state = normalizeSeed(seed);

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  const int = (min: number, max: number): number => {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return lo + Math.floor(next() * (hi - lo + 1));
  };

  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(0, i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  return {
    next,
    int,
    chance: (p) => next() < p,
    pick: (items) => {
      if (items.length === 0) throw new Error("pick() needs a non-empty list");
      return items[int(0, items.length - 1)];
    },
    shuffle,
    distinctInts: (count, min, max) => {
      const range: number[] = [];
      for (let v = Math.ceil(min); v <= Math.floor(max); v++) range.push(v);
      return shuffle(range)
        .slice(0, Math.max(0, count))
        .sort((a, b) => a - b);
    },
  };
}
