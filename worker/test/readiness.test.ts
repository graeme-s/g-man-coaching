import { describe, expect, it } from "vitest";
import { OVERNIGHT_PENDING_UNTIL, computeReadiness, getReadiness, overnightPending } from "../src/readiness";
import { shiftDate } from "../src/intervals";
import { snapshotTool } from "../src/tools";

const TODAY = "2026-06-15";
const day = (n: number) => shiftDate(TODAY, -n); // n days ago

// 60 days of records. Overrides by "days ago": { 0: {...today}, 1: {...yesterday} }.
// Default day: hrv alternates 58/62 (mean 60, SD ~2), RHR 50, sleep 7 h, ctl 50 / atl 60 (form -10).
function make(over: Record<number, any> = {}, base: any = {}) {
  const out: any[] = [];
  for (let n = 59; n >= 0; n--) {
    out.push({ id: day(n), hrv: n % 2 ? 58 : 62, restingHR: 50, sleepSecs: 7 * 3600, ctl: 50, atl: 60, ...base, ...(over[n] ?? {}) });
  }
  return out;
}
const flags = (days: any[]) => computeReadiness(days, TODAY).flags;

describe("baselines", () => {
  it("computes HRV mean, sample SD, normal range and averages", () => {
    const r = computeReadiness(make(), TODAY);
    expect(r.hrv.mean).toBe(60);
    expect(r.hrv.sd).toBeCloseTo(2.0, 0); // sample SD of 30x58 and 30x62
    expect(r.hrv.low).toBe(58);
    expect(r.hrv.high).toBe(62);
    expect(r.hrv.today).toBe(62); // n = 0 is even
    expect(r.hrv.avg7).toBeCloseTo(60, 0);
    expect(r.restingHR).toMatchObject({ mean: 50, today: 50, avg7: 50, days: 60 });
  });
  it("needs at least 14 days of data for a baseline", () => {
    const sparse = (k: number) => make().slice(60 - k); // only the last k days
    const few = computeReadiness(sparse(13), TODAY);
    expect(few.hrv.mean).toBeNull();
    expect(few.hrv.reason).toMatch(/need 14/);
    expect(few.restingHR.mean).toBeNull();
    expect(few.flags.hrv_low).toBeNull();
    expect(few.flags.rhr_up).toBeNull();
    const enough = computeReadiness(sparse(14), TODAY);
    expect(enough.hrv.mean).not.toBeNull();
    expect(enough.hrv.reason).toBeUndefined();
  });
  it("ignores records outside the 60 days and without an id", () => {
    const r = computeReadiness([...make(), { id: day(61), restingHR: 200 }, { restingHR: 200 }], TODAY);
    expect(r.restingHR.mean).toBe(50);
  });
});

describe("hrv_low", () => {
  it("is true only strictly below the normal range", () => {
    const { low } = computeReadiness(make(), TODAY).hrv;
    expect(low).toBe(58);
    expect(flags(make({ 0: { hrv: 57 } })).hrv_low).toBe(true);
    expect(flags(make({ 0: { hrv: 58 } })).hrv_low).toBe(false);
    expect(flags(make({ 0: { hrv: 70 } })).hrv_low).toBe(false);
  });
  it("is null when today has no HRV, even if yesterday does", () => {
    expect(flags(make({ 0: { hrv: null }, 1: { hrv: 30 } })).hrv_low).toBeNull();
    expect(flags(make({ 0: { hrv: null }, 1: { hrv: null } })).hrv_low).toBeNull();
  });
  it("uses today's HRV when present, and says so", () => {
    const r = computeReadiness(make({ 0: { hrv: 70 }, 1: { hrv: 30 } }), TODAY);
    expect(r.flags.hrv_low).toBe(false);
    expect(r.hrv.today).toBe(70);
    expect(r.hrv.recorded_today).toBe(true);
    expect(r.hrv.last_known).toEqual({ value: 70, date: TODAY });
  });
  it("with today missing: no current value, yesterday only as last_known", () => {
    const r = computeReadiness(make({ 0: { hrv: null }, 1: { hrv: 30 } }), TODAY);
    expect(r.hrv.today).toBeNull();
    expect(r.hrv.recorded_today).toBe(false);
    expect(r.hrv.last_known).toEqual({ value: 30, date: day(1) });
  });
  it("last_known looks back 14 days, not further", () => {
    const miss = (upTo: number) => Object.fromEntries(Array.from({ length: upTo + 1 }, (_, n) => [n, { hrv: null }]));
    expect(computeReadiness(make({ ...miss(12), 13: { hrv: 40 } }), TODAY).hrv.last_known).toEqual({ value: 40, date: day(13) });
    expect(computeReadiness(make({ ...miss(13), 14: { hrv: 40 } }), TODAY).hrv.last_known).toBeUndefined();
  });
  it("uses the fallback HRV field names", () => {
    const days = make({}, { hrv: undefined, hrv4TrainingHRV: 60 });
    expect(computeReadiness(days, TODAY).hrv.mean).toBe(60);
  });
});

describe("rhr_up", () => {
  // Today and yesterday are part of the 60-day mean, so offset them with two low days (45, 45):
  // the mean is then exactly 50 and the limit exactly 55.
  const withMean50 = (t: number, y: number) =>
    make({ 0: { restingHR: t }, 1: { restingHR: y }, 2: { restingHR: 45 }, 3: { restingHR: 45 } });
  it("is true when both today and yesterday are 5+ bpm above the mean", () => {
    expect(flags(make({ 0: { restingHR: 60 }, 1: { restingHR: 60 } })).rhr_up).toBe(true);
  });
  it("counts exactly 5 bpm above the mean, not 4.9", () => {
    expect(computeReadiness(withMean50(55, 55), TODAY).restingHR.mean).toBe(50);
    expect(flags(withMean50(55, 55)).rhr_up).toBe(true);
    expect(flags(withMean50(54.9, 55)).rhr_up).toBe(false);
    expect(flags(withMean50(55, 54.9)).rhr_up).toBe(false);
  });
  it("is false when only one of the two days is high", () => {
    expect(flags(make({ 0: { restingHR: 62 } })).rhr_up).toBe(false);
    expect(flags(make({ 1: { restingHR: 62 } })).rhr_up).toBe(false);
  });
  it("is false when a known day is below the line, null when it cannot be known", () => {
    expect(flags(make({ 0: { restingHR: 62 }, 1: { restingHR: null } })).rhr_up).toBeNull();
    expect(flags(make({ 0: { restingHR: 50 }, 1: { restingHR: null } })).rhr_up).toBe(false);
    expect(flags(make({ 0: { restingHR: null }, 1: { restingHR: null }, 2: { restingHR: null } })).rhr_up).toBeNull();
  });
  it("with today missing it is unknown (never shifts to yesterday + the day before)", () => {
    const r = computeReadiness(make({ 0: { restingHR: null }, 1: { restingHR: 70 }, 2: { restingHR: 70 }, 3: { restingHR: 45 }, 4: { restingHR: 45 } }), TODAY);
    expect(r.flags.rhr_up).toBeNull();
    expect(r.restingHR.recorded_today).toBe(false);
    expect(r.restingHR.today).toBeNull();
    expect(r.restingHR.last_known).toEqual({ value: 70, date: day(1) });
  });
  it("with today present, reports today and yesterday as the days used", () => {
    expect(computeReadiness(make(), TODAY).restingHR.dates).toEqual([day(1), day(0)]);
  });
});

describe("short_sleep", () => {
  it("is true under 6 h, false at exactly 6 h", () => {
    expect(flags(make({ 0: { sleepSecs: 6 * 3600 - 1 } })).short_sleep).toBe(true);
    expect(flags(make({ 0: { sleepSecs: 6 * 3600 } })).short_sleep).toBe(false);
    expect(flags(make({ 0: { sleepSecs: 8 * 3600 } })).short_sleep).toBe(false);
  });
  it("is null when sleep is missing or 0", () => {
    expect(flags(make({ 0: { sleepSecs: null }, 1: { sleepSecs: null } })).short_sleep).toBeNull();
    expect(flags(make({ 0: { sleepSecs: 0 }, 1: { sleepSecs: 0 } })).short_sleep).toBeNull();
  });
  it("with today missing or 0, sleep is unknown and yesterday is only last_known", () => {
    for (const today of [null, 0]) {
      const r = computeReadiness(make({ 0: { sleepSecs: today }, 1: { sleepSecs: 5 * 3600 } }), TODAY);
      expect(r.flags.short_sleep).toBeNull();
      expect(r.sleep).toEqual({ last_night_hours: null, date: null, status: "not_recorded", recorded_last_night: false, last_known: { hours: 5, date: day(1) } });
    }
    const ok = computeReadiness(make({ 0: { sleepSecs: 8 * 3600 }, 1: { sleepSecs: 5 * 3600 } }), TODAY);
    expect(ok.sleep).toMatchObject({ date: TODAY, recorded_last_night: true, last_known: { hours: 8, date: TODAY } });
  });
  it("reports last night's hours", () => {
    expect(computeReadiness(make({ 0: { sleepSecs: 5.5 * 3600 } }), TODAY).sleep.last_night_hours).toBe(5.5);
  });
});

describe("form_high_risk", () => {
  const hr = (over: any, mode?: any) => computeReadiness(make({ 0: over }), TODAY, mode).flags.form_high_risk;
  it("percent mode (default): true below -30% of CTL, false at exactly -30%", () => {
    expect(hr({ ctl: 100, atl: 130.5 })).toBe(true);
    expect(hr({ ctl: 100, atl: 130 })).toBe(false);
    expect(hr({ ctl: 50, atl: 45 })).toBe(false);
    // -20 points on CTL 50 is -40%: high risk in percent mode, fine in absolute mode.
    expect(hr({ ctl: 50, atl: 70 })).toBe(true);
    expect(hr({ ctl: 50, atl: 70 }, "absolute")).toBe(false);
  });
  it("absolute mode: true below -30 points, false at exactly -30", () => {
    expect(hr({ ctl: 40, atl: 70.5 }, "absolute")).toBe(true);
    expect(hr({ ctl: 40, atl: 70 }, "absolute")).toBe(false);
  });
  it("CTL 30 / ATL 45: -15 points is optimal in absolute mode, -50% is high_risk in percent mode", () => {
    const abs = computeReadiness(make({ 0: { ctl: 30, atl: 45 } }), TODAY, "absolute");
    expect(abs.form).toEqual({ value: -15, date: TODAY, percent: -50, zone: "optimal", mode: "absolute" });
    expect(abs.flags.form_high_risk).toBe(false);
    const pct = computeReadiness(make({ 0: { ctl: 30, atl: 45 } }), TODAY, "percent");
    expect(pct.form).toEqual({ value: -15, date: TODAY, percent: -50, zone: "high_risk", mode: "percent" });
    expect(pct.flags.form_high_risk).toBe(true);
    expect(pct.status).toBe("red");
  });
  it("uses the latest day that has both CTL and ATL", () => {
    const r = computeReadiness(make({ 0: { ctl: null, atl: null }, 1: { ctl: 40, atl: 80 } }), TODAY);
    expect(r.form).toEqual({ value: -40, date: day(1), percent: -100, zone: "high_risk", mode: "percent" });
    expect(r.flags.form_high_risk).toBe(true);
  });
  it("is null with no fitness data, and unknown in percent mode when CTL is 0", () => {
    expect(flags(make({}, { ctl: null, atl: null })).form_high_risk).toBeNull();
    const zero = computeReadiness(make({}, { ctl: 0, atl: 10 }), TODAY);
    expect(zero.form).toMatchObject({ value: -10, percent: null, zone: null });
    expect(zero.flags.form_high_risk).toBeNull();
    expect(computeReadiness(make({}, { ctl: 0, atl: 40 }), TODAY, "absolute").flags.form_high_risk).toBe(true);
  });
  it("getReadiness reads FORM_BAND_MODE (default percent)", async () => {
    const f: any = async () => new Response(JSON.stringify(make({ 0: { ctl: 30, atl: 45 } })));
    const e = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
    const NOW = new Date(`${TODAY}T12:00:00Z`);
    expect((await getReadiness(e, NOW, f)).form.mode).toBe("percent");
    expect((await getReadiness({ ...e, FORM_BAND_MODE: "absolute" }, NOW, f)).form.zone).toBe("optimal");
  });
});

describe("status", () => {
  const bad = {
    hrv: { hrv: 40 }, rhr: { restingHR: 70 }, sleep: { sleepSecs: 4 * 3600 }, form: { ctl: 30, atl: 70 },
  };
  it("green with no flags", () => {
    const r = computeReadiness(make(), TODAY);
    expect(r.status).toBe("green");
    expect(r.unknown_flags).toBe(0);
  });
  it("amber with exactly one flag", () => {
    const r = computeReadiness(make({ 0: bad.sleep }), TODAY);
    expect(r.status).toBe("amber");
  });
  it("red with two flags", () => {
    expect(computeReadiness(make({ 0: { ...bad.sleep, ...bad.hrv } }), TODAY).status).toBe("red");
  });
  it("red with form_high_risk alone", () => {
    const r = computeReadiness(make({ 0: bad.form }), TODAY);
    expect(r.flags).toMatchObject({ form_high_risk: true, short_sleep: false });
    expect(r.status).toBe("red");
  });
  it("uses known flags only and counts the unknown ones", () => {
    const r = computeReadiness(make({ 0: { ...bad.sleep, hrv: null }, 1: { hrv: null } }), TODAY);
    expect(r.flags.hrv_low).toBeNull();
    expect(r.unknown_flags).toBe(1);
    expect(r.status).toBe("amber");
    expect(r.summary).toContain("1 of 4 flags unknown");
    expect(r.summary).toContain("short_sleep");
  });
  it("is green with 4 unknown flags when there is no data at all", () => {
    const r = computeReadiness([], TODAY);
    expect(r.status).toBe("green");
    expect(r.unknown_flags).toBe(4);
    expect(r.flags).toEqual({ hrv_low: null, rhr_up: null, short_sleep: null, form_high_risk: null });
  });
});

describe("getReadiness", () => {
  it("makes ONE wellness call for the 60 days ending today (local)", async () => {
    const urls: string[] = [];
    const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
    // 23:30 UTC on 14 June is already 15 June in London (summer).
    const r = await getReadiness(env, new Date("2026-06-14T23:30:00Z"), async (u) => {
      urls.push(u);
      return new Response(JSON.stringify(make()));
    });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(`oldest=${day(59)}&newest=${TODAY}`);
    expect(r.status).toBe("green");
  });
});

describe("get_snapshot readiness", () => {
  it("includes readiness, with unknown flags omitted from the output", async () => {
    const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
    const now = new Date("2026-06-15T12:00:00Z");
    const wellness = make({ 0: { sleepSecs: 5 * 3600, hrv: null }, 1: { hrv: null } });
    const f = async (url: string) => {
      let body: any = [];
      if (url.includes("/wellness/")) body = wellness[59];
      else if (url.includes("/wellness?")) body = wellness;
      return new Response(JSON.stringify(body));
    };
    const res: any = await snapshotTool(env, f, now);
    expect(res.isError).toBeUndefined();
    const r = res.structuredContent.readiness;
    expect(r.status).toBe("amber");
    expect(r.flags).toEqual({ rhr_up: false, short_sleep: true, form_high_risk: false });
    expect(r.unknown_flags).toBe(1);
    expect(r.hrv.mean).toBeGreaterThan(0);
  });
});

describe("nothing recorded last night", () => {
  const empty = () => make({ 0: { hrv: null, restingHR: null, sleepSecs: null } });
  it("leaves the overnight flags unknown, counts them, and keeps last_known", () => {
    const r = computeReadiness(empty(), TODAY);
    expect(r.flags).toEqual({ hrv_low: null, rhr_up: null, short_sleep: null, form_high_risk: false });
    expect(r.unknown_flags).toBe(3);
    expect(r.status).toBe("green");
    expect(r.hrv.last_known?.date).toBe(day(1));
    expect(r.sleep.last_known?.date).toBe(day(1));
  });
  it("words the summary from the unknown flags", () => {
    expect(computeReadiness(empty(), TODAY).summary)
      .toBe("GREEN: no flags raised; 3 of 4 flags unknown (no HRV, resting HR or sleep recorded last night).");
    expect(computeReadiness(make({ 0: { hrv: null, sleepSecs: null } }), TODAY).summary)
      .toBe("GREEN: no flags raised; 2 of 4 flags unknown (no HRV or sleep recorded last night).");
    expect(computeReadiness(make(), TODAY).summary).toBe("GREEN: no flags raised.");
  });
});

// ---- Pending vs not recorded (issue #39) ----
describe("overnight pending window", () => {
  const envOf = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
  const emptyNight = () => make({ 0: { hrv: null, restingHR: null, sleepSecs: null } });
  const run = (iso: string, days: any[]) =>
    getReadiness(envOf, new Date(iso), async () => new Response(JSON.stringify(days)));

  it("OVERNIGHT_PENDING_UNTIL is 10:00", () => {
    expect(OVERNIGHT_PENDING_UNTIL).toBe("10:00");
  });
  it("overnightPending switches at 10:00 local, in GMT and BST", () => {
    expect(overnightPending(new Date("2026-12-01T09:59:00Z"))).toBe(true); // GMT: 09:59
    expect(overnightPending(new Date("2026-12-01T10:00:00Z"))).toBe(false);
    expect(overnightPending(new Date("2026-06-15T08:59:00Z"))).toBe(true); // BST: 09:59
    expect(overnightPending(new Date("2026-06-15T09:00:00Z"))).toBe(false); // BST: 10:00
  });
  it("07:00 GMT: everything missing is pending, not unknown", async () => {
    const r = await run("2026-12-01T07:00:00Z", make({ 0: { hrv: null, restingHR: null, sleepSecs: null } }).map((d, i, a) => ({ ...d, id: shiftDate("2026-12-01", i - 59) })));
    expect(r.sleep.status).toBe("pending");
    expect(r.hrv.status).toBe("pending");
    expect(r.restingHR.status).toBe("pending");
    expect(r.pending_flags).toBe(3);
    expect(r.unknown_flags).toBe(0);
    expect(r.status).toBe("green");
    expect(r.summary).toBe("GREEN: no flags raised; HRV, resting HR and sleep pending (usually sync by 10am).");
  });
  it("07:00 BST (06:00 UTC): pending; 11:00 BST (10:00 UTC): not recorded", async () => {
    const early = await run("2026-06-15T06:00:00Z", emptyNight());
    expect([early.sleep.status, early.hrv.status, early.restingHR.status]).toEqual(["pending", "pending", "pending"]);
    const late = await run("2026-06-15T10:00:00Z", emptyNight());
    expect([late.sleep.status, late.hrv.status, late.restingHR.status]).toEqual(["not_recorded", "not_recorded", "not_recorded"]);
    expect(late.pending_flags).toBe(0);
    expect(late.unknown_flags).toBe(3);
  });
  it("11:00 GMT: not_recorded, unknown, with the old wording", async () => {
    const days = make({ 0: { sleepSecs: null } }).map((d, i) => ({ ...d, id: shiftDate("2026-12-01", i - 59) }));
    const r = await run("2026-12-01T11:00:00Z", days);
    expect(r.sleep.status).toBe("not_recorded");
    expect(r.pending_flags).toBe(0);
    expect(r.unknown_flags).toBe(1);
    expect(r.summary).toBe("GREEN: no flags raised; 1 of 4 flags unknown (no sleep recorded last night).");
  });
  it("recorded values are 'recorded' at any time of day", () => {
    for (const pending of [true, false]) {
      const r = computeReadiness(make(), TODAY, "percent", pending);
      expect([r.sleep.status, r.hrv.status, r.restingHR.status]).toEqual(["recorded", "recorded", "recorded"]);
      expect(r.pending_flags).toBe(0);
    }
  });
  it("a sleep of 0 counts as missing (pending early)", () => {
    expect(computeReadiness(make({ 0: { sleepSecs: 0 } }), TODAY, "percent", true).sleep.status).toBe("pending");
  });
  it("pending sleep with a known raised flag: status uses known flags only", () => {
    const r = computeReadiness(make({ 0: { sleepSecs: null, hrv: 40 } }), TODAY, "percent", true);
    expect(r.flags.hrv_low).toBe(true);
    expect(r.status).toBe("amber");
    expect(r.pending_flags).toBe(1);
    expect(r.summary).toBe("AMBER: flags raised: hrv_low; sleep pending (usually syncs by 10am).");
  });
  it("pending and genuinely unknown together are counted separately", () => {
    // Sleep pending; form has no CTL/ATL at all, so form_high_risk is unknown for another reason.
    const r = computeReadiness(make({ 0: { sleepSecs: null } }, { ctl: null, atl: null }), TODAY, "percent", true);
    expect(r.pending_flags).toBe(1);
    expect(r.unknown_flags).toBe(1);
    expect(r.summary).toBe("GREEN: no flags raised; sleep pending (usually syncs by 10am); 1 of 4 flags unknown (not enough other data for form_high_risk).");
  });
  it("early with no data at all: 3 pending + form unknown", () => {
    const r = computeReadiness([], TODAY, "percent", true);
    expect(r.pending_flags).toBe(3);
    expect(r.unknown_flags).toBe(1);
  });
});

describe("wake-date convention (CONFIRMED 1 Dec 2026)", () => {
  it("no watch on the night of 30 Nov -> 1 Dec: 1 Dec has no sleep, the 6.1 h on 30 Nov is the night of 29 -> 30 Nov", () => {
    const today = "2026-12-01";
    const days: any[] = [];
    for (let n = 59; n >= 0; n--) days.push({ id: shiftDate(today, -n), hrv: n % 2 ? 58 : 62, restingHR: 50, sleepSecs: 7 * 3600, ctl: 50, atl: 60 });
    days[59] = { id: today, hrv: 60, restingHR: 50, ctl: 50, atl: 60 }; // 1 Dec: HRV and RHR synced at 06:57, no sleep
    days[58] = { ...days[58], sleepSecs: 6.1 * 3600 }; // 30 Nov
    const early = computeReadiness(days, today, "percent", true); // 07:00
    expect(early.sleep).toEqual({ last_night_hours: null, date: null, status: "pending", recorded_last_night: false, last_known: { hours: 6.1, date: "2026-11-30" } });
    expect(early.hrv.status).toBe("recorded");
    expect(early.restingHR.status).toBe("recorded");
    expect(early.flags.short_sleep).toBeNull(); // 30 Nov's 6.1 h is NOT last night's sleep
    const late = computeReadiness(days, today, "percent", false); // 11:00
    expect(late.sleep.status).toBe("not_recorded");
    expect(late.sleep.last_known).toEqual({ hours: 6.1, date: "2026-11-30" }); // context only, the night of 29 -> 30 Nov
  });
});
