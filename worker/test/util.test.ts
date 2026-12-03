import { describe, expect, it } from "vitest";
import { clampDays, finiteOrNull, finiteOrUndefined, mean, round1, round1Opt, round2, round2Opt, roundTo } from "../src/util";

describe("rounding", () => {
  it("rounds to the requested decimals", () => {
    expect(round1(1.25)).toBe(1.3);
    expect(round1(-1.26)).toBe(-1.3);
    expect(round2(1.005 + 1e-9)).toBe(1.01);
    expect(round2(3.14159)).toBe(3.14);
    expect(roundTo(1234.5, 0)).toBe(1235);
    expect(roundTo(0, 2)).toBe(0);
  });
  it("passes NaN and infinities through", () => {
    expect(round1(NaN)).toBeNaN();
    expect(round2(Infinity)).toBe(Infinity);
  });
  it("Opt variants keep undefined and round numbers like the plain ones", () => {
    expect(round1Opt(undefined)).toBeUndefined();
    expect(round2Opt(undefined)).toBeUndefined();
    expect(round1Opt(0)).toBe(0);
    expect(round1Opt(2.349)).toBe(2.3);
    expect(round2Opt(2.349)).toBe(2.35);
  });
});

describe("mean", () => {
  it("averages", () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
    expect(mean([5])).toBe(5);
  });
  it("gives NaN for an empty list (callers guard against it)", () => {
    expect(mean([])).toBeNaN();
  });
});

describe("finiteOrUndefined / finiteOrNull", () => {
  const good = [0, -3, 1.5];
  const bad = [NaN, Infinity, -Infinity, "5", null, undefined, {}, [], true];
  it("keep finite numbers, including 0", () => {
    for (const v of good) {
      expect(finiteOrUndefined(v)).toBe(v);
      expect(finiteOrNull(v)).toBe(v);
    }
  });
  it("replace everything else", () => {
    for (const v of bad) {
      expect(finiteOrUndefined(v)).toBeUndefined();
      expect(finiteOrNull(v)).toBeNull();
    }
  });
});

describe("clampDays", () => {
  it("floors and clamps into [min, max]", () => {
    expect(clampDays(10.9, 5, 1, 30)).toBe(10);
    expect(clampDays(0, 5, 1, 30)).toBe(1);
    expect(clampDays(-4, 5, 1, 30)).toBe(1);
    expect(clampDays(999, 5, 1, 30)).toBe(30);
    expect(clampDays(1, 5, 1, 30)).toBe(1);
    expect(clampDays(30, 5, 1, 30)).toBe(30);
    expect(clampDays(0.5, 5, 0, 30)).toBe(0);
    expect(clampDays(0, 5, 0, 30)).toBe(0);
  });
  it("uses the fallback for anything that is not a finite number", () => {
    for (const v of [undefined, null, NaN, Infinity, -Infinity, "7", {}]) expect(clampDays(v, 14, 1, 30)).toBe(14);
  });
  it("clamps the fallback as well", () => {
    expect(clampDays(undefined, 99, 1, 30)).toBe(30);
    expect(clampDays(undefined, 0, 1, 30)).toBe(1);
  });
});
