// Small pure helpers shared by several modules.

// Rounding to a fixed number of decimals.
export const roundTo = (n: number, dp: number): number => Math.round(n * 10 ** dp) / 10 ** dp;
export const round1 = (n: number): number => roundTo(n, 1);
export const round2 = (n: number): number => roundTo(n, 2);

// Same, but a missing value stays missing.
export const round1Opt = (v: number | undefined): number | undefined => (v === undefined ? undefined : round1(v));
export const round2Opt = (v: number | undefined): number | undefined => (v === undefined ? undefined : round2(v));

// Plain average. An empty list gives NaN (callers check for that themselves).
export const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;

// A real, finite number, or undefined for anything else (strings, null, NaN, Infinity).
export const finiteOrUndefined = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// Same, but null for anything else.
export const finiteOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Whole number of days kept between `min` and `max`. Anything that is not a finite number becomes `fallback`
// (which is clamped too).
export const clampDays = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.min(Math.max(n, min), max);
};
