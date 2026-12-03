// `fields=` on the activity and wellness list calls: each caller sends its own field list, and the list covers
// every field the code reads. Fake data, no network.
//
// Three checks per caller:
//   1. the request carries `fields=` with exactly the caller's exported list;
//   2. answers built from only the listed fields (what intervals.icu returns: listed fields, nulls left out) give the
//      SAME tool output as the full records;
//   3. every field the code reads from a record is in the list (records are wrapped so each read is logged).
import { describe, expect, it } from "vitest";
import { fieldsQuery } from "../src/intervals";
import { DUPLICATE_FIELDS } from "../src/duplicates";
import { SNAPSHOT_WELLNESS_FIELDS, snapshotActivityFields, MAP_ACTIVITY_FIELDS, mapActivity } from "../src/snapshot";
import { TRENDS_ACTIVITY_FIELDS, TRENDS_WELLNESS_FIELDS } from "../src/trends";
import { WEEKLY_ACTIVITY_FIELDS } from "../src/weekly";
import { POWER_CURVE_ACTIVITY_FIELDS } from "../src/powercurve";
import { activityTool, listActivitiesTool, LIST_ACTIVITY_FIELDS, powerCurveTool, snapshotTool, trendsTool, weeklyTool } from "../src/tools";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-12-02T14:00:00Z");

// ---- rich fake data: every field the code reads, plus plenty it does not (including big curves) ----
const day = (n: number) => new Date(Date.UTC(2026, 11, 2) - n * 86400000).toISOString().slice(0, 10);
const junkWellness = { kcalConsumed: 2000, bodyFat: 18.5, locked: false, sportInfo: [{ type: "Ride", eftp: 251 }], menstrualPhase: null };
const wellness = Array.from({ length: 60 }, (_, i) => {
  const n = 59 - i;
  return {
    id: day(n), updated: `${day(n)}T06:30:00.000+00:00`, weight: 80 + (n % 3) / 10, restingHR: 48 + (n % 5), steps: 3000 + n,
    sleepSecs: n % 7 === 0 ? 0 : 25000 + n * 10, ctl: 40 + (59 - n) / 10, atl: 45 + (n % 4), rampRate: 1 + (n % 3) / 10,
    ...(n % 2 ? { hrv: 60 + n % 9 } : n % 3 ? { hrv4TrainingHRV: 70 + n % 7 } : { hrvSDNN: 55 + n % 5 }),
    ...(n < 35 ? { avgSleepingHR: 45, sleepScore: 80, sleepQuality: 3, respiration: 14, spO2: 97, readiness: 70, soreness: 2,
      fatigue: 3, stress: 2, mood: 4, motivation: 4, injury: 1, comments: `note ${n}`, vo2max: 54, hrvSDNN: 50 } : {}),
    ...junkWellness,
  };
});
const bigCurve = { secs: [5, 60, 300, 1200], watts: [900, 320, 250, 0] };
const act = (id: string, extra: any) => ({
  id, name: id, type: "VirtualRide", source: "ZWIFT", device_name: "Zwift", start_date: `${extra.start_date_local}Z`,
  moving_time: 3600, elapsed_time: 3700, icu_distance: 30000, average_heartrate: 150, max_heartrate: 180, icu_training_load: 70,
  hr_load: 65, icu_average_watts: 220, icu_weighted_avg_watts: 235, icu_rolling_ftp: 248, calories: 700, total_elevation_gain: 250,
  icu_hr_zone_times: [100, 200, 300], icu_zone_times: [{ id: "Z1", secs: 600 }, { id: "Z2", secs: 3000 }], stream_types: ["time", "watts", "heartrate", "latlng"],
  device_watts: true, icu_sync_date: `${extra.start_date_local}:30Z`, analyzed: "2026-12-01T10:00:00Z", updated: "2026-12-01T11:00:00Z",
  icu_ftp: 250, lthr: 170, athlete_max_hr: 190, icu_resting_hr: 50, icu_weight: 80, icu_hr_zones: [120, 140, 155, 165, 175, 185, 190],
  icu_power_zones: [55, 75, 90, 105, 120, 150, 999], icu_power_hr_z2: 1.38, icu_power_hr_z2_mins: 26,
  // not read by any caller: these make up most of a real payload
  icu_power_curve_raw: bigCurve, icu_hr_curve: bigCurve, route_id: 5, notes: "hello", pace_curve: bigCurve, ...extra,
});
const activities = [
  act("z1", { start_date_local: "2026-11-30T18:00:00" }),
  act("z2", { start_date_local: "2026-11-25T18:00:00", icu_rolling_ftp: 245, icu_power_hr_z2: 1.34 }),
  // HealthFit copy of z1 (a duplicate that must stay hidden)
  act("hf", { start_date_local: "2026-11-30T18:01:00", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit", device_name: "iPhone", stream_types: ["time", "heartrate"], device_watts: null, icu_average_watts: null }),
  act("run", { type: "Run", source: "GARMIN", start_date_local: "2026-11-28T07:00:00", stream_types: ["time", "heartrate", "latlng"], device_watts: null, icu_average_watts: null, start_latlng: [51, 0], icu_ftp: null }),
  act("wt", { type: "WeightTraining", source: "STRAVA", start_date_local: "2026-12-01T12:00:00", moving_time: 1800, stream_types: ["time"], device_watts: null, icu_average_watts: null }),
];

// What intervals.icu does with `fields=`: keep the listed fields, leave out nulls.
const only = (rec: any, fields: string[]) => Object.fromEntries(Object.entries(rec).filter(([k, v]) => fields.includes(k) && v !== null && v !== undefined));
// A record that logs every field name read from it. (`then`, `toJSON` etc. are not fields.)
const logged = (rec: any, seen: Set<string>) => new Proxy(rec, {
  get(t, k, r) { if (typeof k === "string" && k in t) seen.add(k); return Reflect.get(t, k, r); },
});

type Mode = "full" | "filtered" | "logged";
function fake(mode: Mode, data: { wellness?: any[]; activities?: any[] } = { wellness, activities }) {
  const urls: string[] = [];
  const seen = { wellness: new Set<string>(), activities: new Set<string>() };
  const fn = async (url: string) => {
    urls.push(url);
    const kind = url.includes("/wellness?") ? "wellness" : url.includes("/activities?") ? "activities" : undefined;
    const fields = new URL(url).searchParams.get("fields")?.split(",") ?? [];
    let body: any = [];
    if (kind) {
      const recs = (kind === "wellness" ? data.wellness : data.activities) ?? [];
      body = mode === "filtered" ? recs.map((r) => only(r, fields)) : mode === "logged" ? recs.map((r) => logged(r, seen[kind])) : recs;
    }
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  };
  return { fn, urls, seen };
}
const fieldsOf = (urls: string[], kind: "wellness" | "activities") => {
  const u = urls.filter((x) => x.includes(`/${kind}?`));
  expect(u).toHaveLength(1);
  const f = new URL(u[0]).searchParams.get("fields");
  expect(f).toBeTruthy();
  return f!.split(",");
};
const out = (r: any) => JSON.stringify(r.structuredContent ?? r);

// Run one tool in all three modes and check the three things above.
// `ignore`: fields the code only touches when it copies or scans a whole record (a spread, Object.entries), which a
// per-field log cannot tell from a real read. The same-output check (2) still covers those.
async function check(run: (fn: any) => Promise<any>, expected: { wellness?: readonly string[]; activities?: readonly string[] }, ignore: string[] = []) {
  const full = fake("full");
  const filtered = fake("filtered");
  const logging = fake("logged");
  const fullOut = out(await run(full.fn));
  expect(fullOut).not.toContain("isError");
  const filteredOut = out(await run(filtered.fn));
  // 1. the request carries fields= with exactly the caller's list
  for (const kind of ["wellness", "activities"] as const) {
    if (expected[kind]) expect(fieldsOf(filtered.urls, kind)).toEqual([...new Set(expected[kind])]);
    else expect(filtered.urls.some((u) => u.includes(`/${kind}?`) && u.includes("fields="))).toBe(false);
  }
  // 2. same output from listed fields only
  expect(filteredOut).toBe(fullOut);
  // 3. every field read is listed
  await run(logging.fn);
  for (const kind of ["wellness", "activities"] as const) {
    const listed = new Set(expected[kind] ?? []);
    const missing = [...logging.seen[kind]].filter((k) => !listed.has(k) && !ignore.includes(k));
    expect(missing, `${kind} fields read but not requested`).toEqual([]);
  }
}

describe("fieldsQuery", () => {
  it("is empty without a list and a de-duplicated comma list with one", () => {
    expect(fieldsQuery()).toBe("");
    expect(fieldsQuery([])).toBe("");
    expect(fieldsQuery(["id", "name", "id"])).toBe("&fields=id,name");
  });
});

describe("the lists", () => {
  it("every duplicate-detection field is in each activity list", () => {
    for (const list of [snapshotActivityFields(), TRENDS_ACTIVITY_FIELDS, WEEKLY_ACTIVITY_FIELDS, POWER_CURVE_ACTIVITY_FIELDS, LIST_ACTIVITY_FIELDS]) {
      for (const f of DUPLICATE_FIELDS) expect(list).toContain(f);
    }
  });
  it("mapActivity reads only listed fields", () => {
    const seen = new Set<string>();
    mapActivity(logged(activities[0], seen));
    expect([...seen].filter((k) => !MAP_ACTIVITY_FIELDS.includes(k))).toEqual([]);
  });
  it("no list carries the per-activity curves", () => {
    for (const list of [snapshotActivityFields(), TRENDS_ACTIVITY_FIELDS, WEEKLY_ACTIVITY_FIELDS, LIST_ACTIVITY_FIELDS]) {
      expect(list.some((f) => /curve/.test(f))).toBe(false);
    }
  });
});

describe("get_snapshot", () => {
  it("asks for its wellness and activity fields and gives the same answer", async () => {
    await check((fn) => snapshotTool(env, fn, NOW), { wellness: SNAPSHOT_WELLNESS_FIELDS, activities: snapshotActivityFields() }, Object.keys(junkWellness));
  });
  it("the answer actually uses the data (not an empty comparison)", async () => {
    const r: any = await snapshotTool(env, fake("filtered").fn, NOW);
    const sc = r.structuredContent;
    expect(sc.recentActivities.length).toBeGreaterThan(0);
    expect(sc.possible_duplicates.map((d: any) => d.id)).toEqual(["hf"]);
    expect(sc.wellness.sleepScore).toBe(80);
    expect(sc.readiness.status).toBeDefined();
    expect(sc.settings).toBeDefined();
  });
});

describe("list_activities", () => {
  it("asks for the summary and duplicate fields only", async () => {
    await check((fn) => listActivitiesTool(env, { days: 14 }, fn, NOW), { activities: LIST_ACTIVITY_FIELDS });
    await check((fn) => listActivitiesTool(env, { days: 14, include_duplicates: true }, fn, NOW), { activities: LIST_ACTIVITY_FIELDS });
  });
});

describe("get_trends", () => {
  it("asks for its wellness and activity fields (eftp and z2_efficiency need the activities)", async () => {
    await check((fn) => trendsTool(env, { days: 30 }, fn, NOW), { wellness: TRENDS_WELLNESS_FIELDS, activities: TRENDS_ACTIVITY_FIELDS });
  });
  it("without eftp / z2_efficiency there is no activities call; wellness is still filtered", async () => {
    await check((fn) => trendsTool(env, { days: 30, metrics: ["weight", "hrv", "form"] }, fn, NOW), { wellness: TRENDS_WELLNESS_FIELDS });
  });
  it("the eFTP wellness fallback (sportInfo) still works with the field list", async () => {
    const noActs = { wellness, activities: [] };
    const f = fake("filtered", noActs);
    const r: any = await trendsTool(env, { days: 30, metrics: ["eftp"] }, f.fn, NOW);
    expect(r.structuredContent.metrics.eftp.current).toBe(251);
    expect(r.structuredContent.metrics.eftp.source).toContain("FALLBACK");
  });
});

describe("get_weekly_summary", () => {
  it("asks for its activity fields and gives the same answer", async () => {
    await check((fn) => weeklyTool(env, { weeks: 3 }, fn, NOW), { activities: WEEKLY_ACTIVITY_FIELDS });
  });
});

describe("get_power_curve", () => {
  it("asks for its activity fields and gives the same answer, with and without curves on the records", async () => {
    await check((fn) => powerCurveTool(env, {}, fn, NOW), { activities: POWER_CURVE_ACTIVITY_FIELDS });
    const withCurves = activities.map((a) => ({ ...a, icu_power_curve: bigCurve }));
    const f = fake("filtered", { activities: withCurves });
    const r: any = await powerCurveTool(env, {}, f.fn, NOW);
    expect(r.structuredContent.source).toMatch(/activities\./); // path a still found the curves
  });
});

describe("get_activity keeps full records", () => {
  it("detail full does not filter the single-activity read", async () => {
    const urls: string[] = [];
    const fn = async (url: string) => {
      urls.push(url);
      const body = url.includes("/activity/") ? activities[0] : [];
      return new Response(JSON.stringify(body));
    };
    const r: any = await activityTool(env, { id: "z1", detail: "full" }, fn, NOW);
    expect(r.structuredContent.activity.icu_power_curve_raw).toEqual(bigCurve);
    expect(urls.filter((u) => u.includes("/activity/")).every((u) => !u.includes("fields="))).toBe(true);
  });
});
