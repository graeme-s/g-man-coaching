import { describe, expect, it } from "vitest";
import { formPercent, formZone, parseFormMode, zoneFor } from "../src/form";
import { computeTrends, direction, getTrends } from "../src/trends";

describe("formPercent", () => {
  it("is (ctl - atl) / ctl * 100, null if missing or ctl <= 0", () => {
    expect(formPercent(30, 45)).toBe(-50);
    expect(formPercent(100, 80)).toBe(20);
    expect(formPercent(40, 40)).toBe(0);
    expect(formPercent(0, 10)).toBeNull();
    expect(formPercent(-5, 10)).toBeNull();
    expect(formPercent(null, 10)).toBeNull();
    expect(formPercent(10, undefined)).toBeNull();
  });
});

describe("formZone band edges", () => {
  it("transition is above +20 (exclusive); +20 is fresh", () => {
    expect(formZone(20.01)).toBe("transition");
    expect(formZone(20)).toBe("fresh");
  });
  it("fresh is +5..+20 inclusive; +5 is fresh, just below is grey", () => {
    expect(formZone(5)).toBe("fresh");
    expect(formZone(4.99)).toBe("grey");
  });
  it("grey is -10 (inclusive) to +5 (exclusive); just below -10 is optimal", () => {
    expect(formZone(-10)).toBe("grey");
    expect(formZone(0)).toBe("grey");
    expect(formZone(-10.01)).toBe("optimal");
  });
  it("optimal is -30 (inclusive) to -10 (exclusive); below -30 is high_risk", () => {
    expect(formZone(-30)).toBe("optimal");
    expect(formZone(-30.01)).toBe("high_risk");
    expect(formZone(-80, "absolute")).toBe("high_risk");
  });
  it("null for a missing value", () => {
    expect(formZone(null)).toBeNull();
    expect(formZone(undefined, "absolute")).toBeNull();
    expect(formZone(NaN)).toBeNull();
  });
});

describe("mode handling", () => {
  it("parseFormMode defaults to percent", () => {
    expect(parseFormMode(undefined)).toBe("percent");
    expect(parseFormMode("")).toBe("percent");
    expect(parseFormMode("nonsense")).toBe("percent");
    expect(parseFormMode("percent")).toBe("percent");
    expect(parseFormMode("absolute")).toBe("absolute");
    expect(parseFormMode(" Absolute ")).toBe("absolute");
  });
  it("CTL 30 / ATL 45 is optimal in absolute mode and high_risk in percent mode", () => {
    expect(zoneFor(30, 45, "absolute")).toBe("optimal");
    expect(zoneFor(30, 45, "percent")).toBe("high_risk");
    expect(zoneFor(null, 45, "percent")).toBeNull();
    expect(zoneFor(0, 45, "percent")).toBeNull();
    expect(zoneFor(0, 45, "absolute")).toBe("high_risk");
  });
});

describe("get_trends form_pct and zone", () => {
  const NOW = new Date("2026-06-15T12:00:00Z");
  const recs = [{ id: "2026-06-14", ctl: 40, atl: 40 }, { id: "2026-06-15", ctl: 30, atl: 45 }];
  it("form_pct is daily (ctl - atl) / ctl * 100; form stays absolute; zone follows the mode", () => {
    const pct = computeTrends(recs, 3, ["form", "form_pct"], NOW, "Europe/London", "percent");
    expect(pct.metrics.form!.series.map((p) => p.value)).toEqual([null, 0, -15]);
    expect(pct.metrics.form_pct!.series.map((p) => p.value)).toEqual([null, 0, -50]);
    expect(pct.metrics.form_pct!.current).toBe(-50);
    expect(pct.metrics.form!.zone).toBe("high_risk");
    expect(pct.metrics.form_pct!.zone).toBe("high_risk");
    const abs = computeTrends(recs, 3, ["form", "form_pct"], NOW, "Europe/London", "absolute");
    expect(abs.metrics.form!.zone).toBe("optimal");
    expect(abs.metrics.form_pct!.zone).toBe("optimal");
  });
  it("form_pct direction uses a flat band of 5 percentage points; other metrics have no zone", () => {
    expect(direction("form_pct", 5, 0)).toBe("flat");
    expect(direction("form_pct", -5.01, 0)).toBe("down");
    expect(direction("form_pct", 6, 0)).toBe("up");
    const t = computeTrends(recs, 3, ["ctl"], NOW, "Europe/London", "percent");
    expect(t.metrics.ctl!.zone).toBeUndefined();
  });
  it("getTrends reads FORM_BAND_MODE", async () => {
    const f: any = async () => new Response(JSON.stringify(recs));
    const e = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
    expect((await getTrends(e, { days: 3, metrics: ["form"] }, NOW, f, null)).metrics.form!.zone).toBe("high_risk");
    expect((await getTrends({ ...e, FORM_BAND_MODE: "absolute" }, { days: 3, metrics: ["form"] }, NOW, f, null)).metrics.form!.zone).toBe("optimal");
  });
});
