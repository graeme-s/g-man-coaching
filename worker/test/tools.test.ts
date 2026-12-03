// Tests the MCP tool handlers directly (fake data, no network, no MCP connection).
// Full MCP protocol behaviour is checked separately with `wrangler dev` (see README).
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  activityTool, activityOutput, listActivitiesTool, listOutput, snapshotOutput, snapshotTool, toolDescriptions, GLOSSARY, buildToolDescriptions,
  trendsOutput, trendsTool, weeklyOutput, calendarOutput, powerCurveOutput, hrCurveOutput, similarEffortsOutput,
  runPaceOutput, aerobicOutput, windowOutput,
} from "../src/tools";
import { asOf, isoWithOffset, toLocalTimestamp } from "../src/time";
import { stripEmpty } from "../src/clean";

const NOW = new Date("2026-06-15T12:00:00Z");
const fakeEnv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

const activities = [
  {
    name: "Morning Run", type: "Run", start_date_local: "2026-06-14T07:30:00", moving_time: 1800,
    icu_distance: 5000, average_heartrate: 150, hr_load: 40, icu_rolling_ftp: 250, calories: 400,
    total_elevation_gain: 30, icu_hr_zone_times: [100, 200, 300],
  },
  { name: "Ride", type: "Ride", start_date_local: "2026-06-10T18:00:00" },
];

// Fake fetch that records URLs.
function fake(opts: { acts?: any } = {}) {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    let body: any = "acts" in opts ? opts.acts : activities;
    if (url.includes("/wellness?")) body = [{ id: "2026-06-10", ctl: 40, atl: 45, rampRate: 1 }, { id: "2026-06-15", weight: 80, restingHR: 50, hrv4TrainingHRV: 70, steps: 1, sleepSecs: 2 }];
    return new Response(JSON.stringify(body));
  };
  return { fn, urls };
}

// Check structuredContent against the tool's outputSchema, and that the text block is the same JSON.
function expectValid(res: any, shape: z.ZodRawShape) {
  expect(res.isError).toBeUndefined();
  expect(() => z.object(shape).parse(res.structuredContent)).not.toThrow();
  expect(res.content).toHaveLength(1);
  expect(res.content[0].type).toBe("text");
  expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
}

describe("get_snapshot", () => {
  it("returns structured snapshot matching its schema", async () => {
    const res = await snapshotTool(fakeEnv, fake().fn, NOW);
    expectValid(res, snapshotOutput);
    const s: any = (res as any).structuredContent;
    expect(s.date).toBe("2026-06-15");
    expect(s.fitness).toEqual({ ctl: 40, atl: 45, rampRate: 1 });
    expect(s.recentActivities[0].hrZoneTimes).toEqual([100, 200, 300]);
  });
  it("reports errors as isError", async () => {
    const res: any = await snapshotTool(fakeEnv, async () => { throw new Error("boom"); }, NOW);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("boom");
  });
});

describe("list_activities load fields (issue #37)", () => {
  it("labels hr_load 87 as hrLoad and icu_training_load 66 as trainingLoad", async () => {
    const race = { name: "ZRL", type: "VirtualRide", start_date_local: "2026-06-14T19:00:00", hr_load: 87, icu_training_load: 66, icu_average_watts: 210, icu_weighted_avg_watts: 235 };
    const res: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: [race] }).fn, NOW);
    expectValid(res, listOutput);
    expect(res.structuredContent.activities[0]).toMatchObject({ hrLoad: 87, trainingLoad: 66, avgPower: 210, normalisedPower: 235 });
  });
  it("omits them when absent", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: [{ name: "Walk", start_date_local: "2026-06-14T10:00:00" }] }).fn, NOW);
    const a = res.structuredContent.activities[0];
    expect("trainingLoad" in a || "avgPower" in a || "normalisedPower" in a).toBe(false);
  });
});

describe("list_activities", () => {
  it("defaults to 14 days and maps fields like the snapshot", async () => {
    const f = fake();
    const res: any = await listActivitiesTool(fakeEnv, {}, f.fn, NOW);
    expectValid(res, listOutput);
    expect(res.structuredContent).toMatchObject({ days: 14, from: "2026-06-01", to: "2026-06-15", count: 2 });
    expect(res.structuredContent.activities[0]).toMatchObject({
      date: "2026-06-14", movingTimeSecs: 1800, distanceMetres: 5000, avgHR: 150,
    });
    expect(f.urls[0]).toContain("oldest=2026-06-01&newest=2026-06-15");
  });
  it("lists newest first, leaving missing fields out", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: [...activities].reverse() }).fn, NOW);
    expectValid(res, listOutput);
    expect(res.structuredContent.activities.map((a: any) => a.date)).toEqual(["2026-06-14", "2026-06-10"]);
    expect("avgHR" in res.structuredContent.activities[1]).toBe(false);
  });
  it("uses the athlete's timezone for the window (23:30 UTC in summer is the next day)", async () => {
    const res: any = await listActivitiesTool(fakeEnv, { days: 7 }, fake().fn, new Date("2026-06-15T23:30:00Z"));
    expect(res.structuredContent).toMatchObject({ from: "2026-06-09", to: "2026-06-16" });
  });
  it("reports an intervals.icu error status as isError", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, async () => new Response("x", { status: 401 }), NOW);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("intervals.icu returned 401");
  });
  it("uses the days argument and caps it at 90", async () => {
    const res: any = await listActivitiesTool(fakeEnv, { days: 500 }, fake().fn, NOW);
    expect(res.structuredContent.days).toBe(90);
    expect(res.structuredContent.from).toBe("2026-03-17");
    const res7: any = await listActivitiesTool(fakeEnv, { days: 7 }, fake().fn, NOW);
    expect(res7.structuredContent.from).toBe("2026-06-08");
  });
  it("filters by type (exact, case-insensitive, string or list)", async () => {
    const mixed = [
      ...activities,
      { name: "Zwift", type: "VirtualRide", start_date_local: "2026-06-12T07:00:00", moving_time: 3600 },
    ];
    const types = async (type: any) =>
      ((await listActivitiesTool(fakeEnv, { type }, fake({ acts: mixed }).fn, NOW)) as any).structuredContent;
    expect((await types("run")).activities.map((a: any) => a.name)).toEqual(["Morning Run"]);
    expect((await types("RIDE")).count).toBe(1); // exact: "VirtualRide" is not "Ride"
    expect((await types(["Ride", "virtualride"])).count).toBe(2);
    expect((await types("Swim")).activities).toEqual([]);
    expect((await types(undefined)).count).toBe(3);
  });
  it("applies the type filter after duplicate removal, and with include_duplicates", async () => {
    const copy = {
      id: "b", name: "Copy", type: "VirtualRide", oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"],
      start_date: "2026-06-14T06:31:00Z", start_date_local: "2026-06-14T07:31:00", elapsed_time: 1700,
    };
    const base = { id: "a", ...activities[0], source: "GARMIN", stream_types: ["watts"], start_date: "2026-06-14T06:30:00Z", elapsed_time: 1800 };
    const run = async (extra: any) =>
      ((await listActivitiesTool(fakeEnv, { type: "VirtualRide", ...extra }, fake({ acts: [base, copy] }).fn, NOW)) as any).structuredContent;
    expect((await run({})).count).toBe(0);
    expect((await run({})).duplicates_excluded).toBe(1);
    expect((await run({ include_duplicates: true })).count).toBe(1);
  });
  it("errors if intervals.icu returns a non-list", async () => {
    const res: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: { error: "bad" } }).fn, NOW);
    expect(res.isError).toBe(true);
  });
});

describe("descriptions", () => {
  it("the glossary explains units and the fitness terms", () => {
    for (const word of ["kg", "ms", "bpm", "seconds", "metres", "W", "CTL", "ATL", "Form", "rampRate", "hrZoneTimes"]) {
      expect(GLOSSARY).toContain(word);
    }
  });
  it("every read-tool description points to the glossary instead of repeating it", () => {
    for (const d of Object.values(toolDescriptions)) {
      expect(d).toContain("defined once in this server's instructions");
      expect(d).not.toContain("Units: weight in kg");
    }
  });
  it("dates are described in the TIMEZONE value, not a hard-coded zone", () => {
    expect(JSON.stringify(buildToolDescriptions("America/New_York"))).not.toContain("Europe/London");
    expect(buildToolDescriptions("America/New_York").get_calendar).toContain("America/New_York dates");
    expect(toolDescriptions.get_calendar).toContain("Europe/London dates");
  });
});

// Every property name used anywhere inside a zod output shape (nested objects, arrays, optionals).
function schemaKeys(shape: z.ZodRawShape): Set<string> {
  const keys = new Set<string>();
  const walk = (t: any): void => {
    if (!t) return;
    const def = t._def ?? {};
    if (def.shape) {
      const sh = typeof def.shape === "function" ? def.shape() : def.shape;
      for (const [k, v] of Object.entries(sh)) { keys.add(k); walk(v); }
    }
    for (const inner of [def.innerType, def.element, def.type, def.valueType, def.left, def.right]) walk(inner);
    for (const opt of def.options ?? []) walk(opt);
  };
  for (const [k, v] of Object.entries(shape)) { keys.add(k); walk(v); }
  return keys;
}

describe("descriptions only name their own tool's output fields", () => {
  const outputs: Record<string, z.ZodRawShape> = {
    get_snapshot: snapshotOutput, get_activity: activityOutput, list_activities: listOutput,
    get_trends: trendsOutput, get_weekly_summary: weeklyOutput, get_calendar: calendarOutput,
    get_power_curve: powerCurveOutput, get_hr_curve: hrCurveOutput, find_similar_efforts: similarEffortsOutput,
    get_run_pace: runPaceOutput, get_aerobic_efficiency: aerobicOutput, get_activity_window: windowOutput,
  };
  // Fields that another tool's output has but that this tool's description may name (e.g. as a cross-reference
  // or an input), per tool. Keep this short: each entry should be a deliberate mention.
  const allowed: Record<string, string[]> = {};
  // A backticked word that looks like a field name, e.g. `next_race` or `wellness_fields_available`.
  const mentioned = (d: string) => [...d.matchAll(/`([A-Za-z][A-Za-z0-9_]*)`/g)].map((m) => m[1]);

  it("covers every output schema listed", () => {
    for (const name of Object.keys(outputs)) expect(Object.keys(toolDescriptions)).toContain(name);
  });

  for (const [name, shape] of Object.entries(outputs)) {
    it(`${name} does not name a field that only another tool returns`, () => {
      const own = schemaKeys(shape);
      const others = new Set<string>();
      for (const [other, sh] of Object.entries(outputs)) if (other !== name) for (const k of schemaKeys(sh)) others.add(k);
      const stray = mentioned((toolDescriptions as Record<string, string>)[name])
        .filter((w) => others.has(w) && !own.has(w) && !(allowed[name] ?? []).includes(w));
      expect(stray).toEqual([]);
    });
  }

  it("get_snapshot describes the race and extra wellness fields, get_trends does not", () => {
    for (const w of ["next_race", "days_to_next_race", "calendar_unavailable", "wellness_fields_available"]) {
      expect(toolDescriptions.get_snapshot).toContain(w);
      expect(toolDescriptions.get_trends).not.toContain(w);
    }
  });

  it("get_snapshot description has no broken sentence join", () => {
    expect(toolDescriptions.get_snapshot).not.toMatch(/\)\.\s+and the last 14 days/);
  });
});

// Walks any JSON and fails if it finds a null.
// form.bands is the one place where null is the answer (an open end of a band).
const hasNull = (v: any): boolean =>
  v === null || (typeof v === "object" && v !== null && Object.entries(v).some(([k, x]) => k !== "bands" && hasNull(x)));

describe("as_of and local time", () => {
  it("uses +00:00 in winter and +01:00 in summer (BST)", () => {
    expect(isoWithOffset(new Date("2026-11-30T21:40:00Z"))).toBe("2026-11-30T21:40:00+00:00");
    expect(isoWithOffset(new Date("2026-06-15T12:00:00Z"))).toBe("2026-06-15T13:00:00+01:00");
    // Clocks go forward at 01:00 UTC on 29 Mar 2026 and back on 25 Oct 2026.
    expect(isoWithOffset(new Date("2026-03-29T00:59:59Z"))).toBe("2026-03-29T00:59:59+00:00");
    expect(isoWithOffset(new Date("2026-03-29T01:00:00Z"))).toBe("2026-03-29T02:00:00+01:00");
    expect(isoWithOffset(new Date("2026-10-25T01:00:00Z"))).toBe("2026-10-25T01:00:00+00:00");
    expect(asOf(new Date("2026-06-15T23:30:00Z"))).toBe("2026-06-16T00:30:00+01:00");
  });
  it("honours the TIMEZONE var", () => {
    expect(asOf(new Date("2026-11-30T12:00:00Z"), "Europe/Paris")).toBe("2026-11-30T13:00:00+01:00");
  });
  it("converts UTC stamps to local and leaves other text alone", () => {
    expect(toLocalTimestamp("2026-06-14T06:30:00Z")).toBe("2026-06-14T07:30:00+01:00");
    expect(toLocalTimestamp("2026-06-14T06:30:00.123+00:00")).toBe("2026-06-14T07:30:00+01:00");
    expect(toLocalTimestamp("2026-12-14T06:30:00")).toBe("2026-12-14T06:30:00+00:00"); // no zone = assumed UTC
    expect(toLocalTimestamp("2026-06-14")).toBe("2026-06-14");
    expect(toLocalTimestamp(5)).toBe(5);
  });
  it("is on every tool response", async () => {
    const f = fake().fn;
    const trendsFetch = async (url: string) =>
      new Response(JSON.stringify(url.includes("wellness") ? [{ id: "2026-06-14", ctl: 40, atl: 45 }] : []));
    const results: any[] = [
      await snapshotTool(fakeEnv, f, NOW),
      await activityTool(fakeEnv, { id: "latest" }, f, NOW),
      await listActivitiesTool(fakeEnv, {}, f, NOW),
      await trendsTool(fakeEnv, { days: 7, metrics: ["ctl"] }, trendsFetch, NOW),
    ];
    for (const r of results) {
      expect(r.isError).toBeUndefined();
      expect(r.structuredContent.as_of).toBe("2026-06-15T13:00:00+01:00");
      expect(JSON.parse(r.content[0].text).as_of).toBe("2026-06-15T13:00:00+01:00");
    }
    expectValid(results[3], trendsOutput);
    expect(hasNull(results[3].structuredContent)).toBe(false);
  });
  it("shows activity start times as local time", async () => {
    const list: any = await listActivitiesTool(fakeEnv, {}, fake().fn, NOW);
    expect(list.structuredContent.activities[0].startLocal).toBe("2026-06-14T07:30:00");
    const acts = [{ name: "x", start_date_local: "2026-06-14T07:30:00", start_date: "2026-06-14T06:30:00Z", icu_sync_date: "2026-06-14T08:00:00Z" }];
    const latest: any = await activityTool(fakeEnv, { id: "latest", detail: "full" }, fake({ acts }).fn, NOW);
    expect(latest.structuredContent.activity).toMatchObject({
      start_date_local: "2026-06-14T07:30:00", start_date: "2026-06-14T07:30:00+01:00", icu_sync_date: "2026-06-14T09:00:00+01:00",
    });
  });
});

describe("empty fields are stripped from tool output", () => {
  it("removes null, '' and {} and [] but keeps 0, false and list concepts", () => {
    expect(stripEmpty({ a: null, b: "", c: {}, d: [], e: 0, f: false, g: { h: null }, activities: [], i: [1, 0] }, new Set(["activities"])))
      .toEqual({ e: 0, f: false, activities: [], i: [1, 0] });
  });
  it("has no nulls in the snapshot, but keeps an empty activities list", async () => {
    const res: any = await snapshotTool(fakeEnv, fake({ acts: [] }).fn, NOW);
    expectValid(res, snapshotOutput);
    expect(hasNull(res.structuredContent)).toBe(false);
    expect(res.structuredContent.recentActivities).toEqual([]);
    const list: any = await listActivitiesTool(fakeEnv, {}, fake({ acts: [] }).fn, NOW);
    expect(list.structuredContent.activities).toEqual([]);
  });
  it("strips raw-record nulls in get_activity full", async () => {
    const res: any = await activityTool(fakeEnv, { id: "latest", detail: "full" }, fake({ acts: [{ name: "x", start_date_local: "2026-06-14T07:00:00", foo: null, bar: [] }] }).fn, NOW);
    expect(res.structuredContent.activity).toEqual({ name: "x", start_date_local: "2026-06-14T07:00:00", can_edit_feedback: true });
  });
});

describe("snapshot sync freshness", () => {
  const withWellness = (wellnessRange: any[], acts: any[]) => async (url: string) => {
    let body: any = acts;
    if (url.includes("/wellness?")) body = [...wellnessRange, { id: "2026-06-15", weight: 80 }];
    return new Response(JSON.stringify(body));
  };
  it("uses the real sync fields (converted to local) when present", async () => {
    const acts = [
      { start_date_local: "2026-06-14T07:30:00", icu_sync_date: "2026-06-14T08:00:00Z" },
      { start_date_local: "2026-06-13T07:30:00", icu_sync_date: "2026-06-13T20:00:00Z" },
    ];
    const res: any = await snapshotTool(fakeEnv, withWellness([{ id: "2026-06-14", ctl: 1, updated: "2026-06-15T05:00:00Z" }], acts), NOW);
    expectValid(res, snapshotOutput);
    expect(res.structuredContent).toMatchObject({
      last_activity_sync: "2026-06-14T09:00:00+01:00",
      last_wellness_sync: "2026-06-15T06:00:00+01:00",
      sync_source: { activity: "icu_sync_date", wellness: "updated" },
    });
  });
  it("falls back to the newest record and says it is a proxy", async () => {
    const acts = [{ start_date_local: "2026-06-13T07:30:00" }, { start_date_local: "2026-06-14T07:30:00" }];
    const res: any = await snapshotTool(fakeEnv, withWellness([{ id: "2026-06-12", ctl: 1 }, { id: "2026-06-14" }], acts), NOW);
    expect(res.structuredContent.last_activity_sync).toBe("2026-06-14T07:30:00");
    expect(res.structuredContent.last_wellness_sync).toBe("2026-06-15"); // today's record has weight
    expect(res.structuredContent.sync_source.activity).toContain("proxy");
    expect(res.structuredContent.sync_source.wellness).toContain("proxy");
  });
  it("omits the sync fields when there is no data at all", async () => {
    const res: any = await snapshotTool(fakeEnv, async (u: string) => new Response(JSON.stringify([])), NOW);
    expectValid(res, snapshotOutput);
    expect(res.structuredContent.last_activity_sync).toBeUndefined();
    expect(res.structuredContent.last_wellness_sync).toBeUndefined();
  });
});

describe("get_snapshot wellness: today only, with last-known context", () => {
  const withDays = (today: any, range: any[]) => async (url: string) => {
    let body: any = [];
    if (url.includes("/wellness?")) body = [...range.filter((d) => d.id !== today.id), today];
    return new Response(JSON.stringify(body));
  };
  const yesterday = { id: "2026-06-14", hrv: 51.1, restingHR: 52, sleepSecs: 22107, steps: 4000, weight: 79.5 };

  it("uses today's values when present; weight is dated today", async () => {
    const today = { id: "2026-06-15", hrv: 60, restingHR: 48, sleepSecs: 25000, steps: 10, weight: 80 };
    const res: any = await snapshotTool(fakeEnv, withDays(today, [yesterday, today]), NOW);
    expectValid(res, snapshotOutput);
    expect(res.structuredContent.wellness).toEqual({
      hrv: 60, restingHR: 48, sleepSecs: 25000, steps: 10, weight: 80,
      steps_yesterday: { value: 4000, date: "2026-06-14" }, steps_display: "today",
    });
    expect(res.structuredContent.wellness_dates).toEqual({ weight: "2026-06-15" });
    expect(res.structuredContent.wellness_last_known.hrv).toEqual({ value: 60, date: "2026-06-15" });
  });
  it("does NOT fall back to yesterday for overnight metrics; reports them as last known", async () => {
    const today = { id: "2026-06-15", weight: 80 }; // watch not worn: only weight
    const res: any = await snapshotTool(fakeEnv, withDays(today, [yesterday, today]), NOW);
    expectValid(res, snapshotOutput);
    expect(res.structuredContent.wellness).toEqual({ weight: 80, steps_yesterday: { value: 4000, date: "2026-06-14" }, steps_display: "today" });
    expect(res.structuredContent.wellness_dates).toEqual({ weight: "2026-06-15" });
    expect(res.structuredContent.wellness_last_known).toEqual({
      hrv: { value: 51.1, date: "2026-06-14" }, restingHR: { value: 52, date: "2026-06-14" },
      sleepSecs: { value: 22107, date: "2026-06-14" }, steps: { value: 4000, date: "2026-06-14" },
    });
    // Readiness agrees: unknown flags, last_known filled, status counts the unknowns.
    const r = res.structuredContent.readiness;
    expect(r.hrv.recorded_today).toBe(false);
    expect(r.hrv.last_known.date).toBe("2026-06-14");
    expect(r.sleep.recorded_last_night).toBe(false);
    expect(r.unknown_flags).toBeGreaterThanOrEqual(3);
  });
  it("weight still falls back to the most recent in 14 days; other values older than 14 days are dropped", async () => {
    const old = { id: "2026-06-13", hrv: 40, restingHR: 60, sleepSecs: 1000, steps: 5, weight: 78 };
    const res: any = await snapshotTool(fakeEnv, withDays({ id: "2026-06-15" }, [old]), NOW);
    expect(res.structuredContent.wellness).toEqual({ weight: 78, steps_display: "today" });
    expect(res.structuredContent.wellness_dates).toEqual({ weight: "2026-06-13" });
    expect(res.structuredContent.wellness_last_known.hrv).toEqual({ value: 40, date: "2026-06-13" });
    const ancient = { ...old, id: "2026-05-20" };
    const res2: any = await snapshotTool(fakeEnv, withDays({ id: "2026-06-15" }, [ancient]), NOW);
    expect(res2.structuredContent.wellness_last_known).toBeUndefined();
  });
});

describe("get_snapshot steps: so far today vs yesterday, switching at 12:00 London", () => {
  // Wellness range holds yesterday's full total and today's partial count (with its update time, UTC).
  const run = (now: string, day: string, prev: string, updated: string) => {
    const today = { id: day, steps: 121, updated };
    const yest = { id: prev, steps: 9500 };
    const fn = async (url: string) =>
      new Response(JSON.stringify(url.includes("/wellness?") ? [yest, today] : []));
    return snapshotTool(fakeEnv, fn, new Date(now)) as Promise<any>;
  };
  // 06:30 and 14:00 London time, in winter (GMT = UTC) and summer (BST = UTC+1).
  it.each([
    ["GMT 06:30", "2026-01-15T06:30:00Z", "2026-01-15", "2026-01-14", "yesterday", "2026-01-15T06:25:00+00:00"],
    ["GMT 14:00", "2026-01-15T14:00:00Z", "2026-01-15", "2026-01-14", "today", "2026-01-15T06:25:00+00:00"],
    ["BST 06:30", "2026-06-15T05:30:00Z", "2026-06-15", "2026-06-14", "yesterday", "2026-06-15T06:25:00+01:00"],
    ["BST 14:00", "2026-06-15T13:00:00Z", "2026-06-15", "2026-06-14", "today", "2026-06-15T06:25:00+01:00"],
    ["BST 11:59", "2026-06-15T10:59:00Z", "2026-06-15", "2026-06-14", "yesterday", "2026-06-15T06:25:00+01:00"],
    ["BST 12:00", "2026-06-15T11:00:00Z", "2026-06-15", "2026-06-14", "today", "2026-06-15T06:25:00+01:00"],
    ["GMT 11:59", "2026-01-15T11:59:00Z", "2026-01-15", "2026-01-14", "yesterday", "2026-01-15T06:25:00+00:00"],
    ["GMT 12:00", "2026-01-15T12:00:00Z", "2026-01-15", "2026-01-14", "today", "2026-01-15T06:25:00+00:00"],
  ])("%s", async (_n, now, day, prev, display, asOfLocal) => {
    const updated = asOfLocal.endsWith("+01:00") ? day + "T05:25:00Z" : day + "T06:25:00Z";
    const res = await run(now, day, prev, updated);
    expectValid(res, snapshotOutput);
    const w = res.structuredContent.wellness;
    expect(w.steps).toBe(121); // so far today, always returned
    expect(w.steps_yesterday).toEqual({ value: 9500, date: prev });
    expect(w.steps_display).toBe(display);
    expect(w.steps_as_of).toBe(asOfLocal);
  });
  it("describes steps as so far today", () => {
    expect(toolDescriptions.get_snapshot).toContain("steps SO FAR today");
    expect(toolDescriptions.get_snapshot).toContain("12:00 Europe/London");
  });
});
