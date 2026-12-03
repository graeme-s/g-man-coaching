// get_activity: latest vs id, summary vs full, duplicates, races, segments. Fake fetch, no network.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { activityOutput, activityTool } from "../src/tools";
import { DUPLICATE_FIELDS } from "../src/duplicates";
import { MAX_INTERVALS, MAX_SEGMENTS, isRaceName, mapSegments, summariseActivity } from "../src/activity";

const NOW = new Date("2026-11-30T12:00:00Z");
const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

const zwift: any = {
  id: "i100", name: "Race: Stage 3", type: "VirtualRide", source: "ZWIFT", race: false,
  start_date: "2026-11-29T18:00:00Z", start_date_local: "2026-11-29T18:00:00", moving_time: 3600, elapsed_time: 3600,
  icu_distance: 30000, total_elevation_gain: 250, icu_average_watts: 220, icu_weighted_avg_watts: 235,
  icu_intensity: 82.5, icu_variability_index: 1.07, icu_training_load: 70, power_load: 70, hr_load: 65,
  icu_rolling_ftp: 248, average_heartrate: 150, max_heartrate: 180, average_cadence: 90, decoupling: 2.1,
  icu_efficiency_factor: 1.5, icu_max_wbal_depletion: 12000, icu_joules_above_ftp: 20000,
  icu_zone_times: [{ id: "Z1", secs: 600 }, { id: "Z2", secs: 3000 }, { id: "SS", secs: 90 }], icu_sweet_spot_min: 84, icu_sweet_spot_max: 97, icu_hr_zone_times: [100, 200, 300],
  interval_summary: ["2x 7m16s 251w"], stream_types: ["time", "watts", "latlng", "heartrate"], device_watts: true,
  has_segments: true,
};
// HealthFit copy of the same ride: flagged as a duplicate of i100.
const copy: any = {
  id: "i101", name: "Zwift", type: "VirtualRide", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit",
  start_date: "2026-11-29T18:00:00Z", start_date_local: "2026-11-29T18:00:00", moving_time: 3600, elapsed_time: 3600,
  stream_types: ["time", "heartrate"], average_heartrate: 140, icu_training_load: 50,
};
const older: any = { id: "i50", name: "Easy spin", start_date_local: "2026-11-25T08:00:00", start_date: "2026-11-25T08:00:00Z", moving_time: 1800 };

// Confirmed live shape: no time/power/HR on the effort, only indices into the streams.
const efforts = [{ id: 1, start_index: 10, end_index: 69, name: "The Grade", segment_id: 555, starred: false }];
// 1 Hz streams, 1000 s: watts 200 (100 from index 10 to 69 -> 300), HR 150, distance 10 m per second.
const N = 1000;
const streamsBody = [
  { type: "time", data: Array.from({ length: N }, (_, i) => i) },
  { type: "watts", data: Array.from({ length: N }, (_, i) => (i >= 10 && i <= 69 ? 300 : 200)) },
  { type: "heartrate", data: Array.from({ length: N }, (_, i) => (i === 69 ? 170 : 150)) },
  { type: "distance", data: Array.from({ length: N }, (_, i) => i * 10) },
];

// Fake API: activity list, single activity, segments (status configurable).
function fake(opts: { list?: any[]; byId?: Record<string, any>; segments?: any; segStatus?: number; streams?: any; streamsStatus?: number; stats?: any; statsStatus?: number } = {}) {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    if (url.includes("/segments")) {
      return opts.segStatus ? new Response("x", { status: opts.segStatus }) : new Response(JSON.stringify(opts.segments ?? efforts));
    }
    if (url.includes("/interval-stats")) {
      // Not set = interval-stats is down (404), so the segment tests below exercise the streams fallback unless they say otherwise.
      if (opts.stats === undefined || opts.statsStatus) return new Response("x", { status: opts.statsStatus ?? 404 });
      return new Response(JSON.stringify(opts.stats));
    }
    if (url.includes("/streams")) {
      return opts.streamsStatus ? new Response("x", { status: opts.streamsStatus }) : new Response(JSON.stringify(opts.streams ?? streamsBody));
    }
    if (url.includes("/athlete/i0/activities")) return new Response(JSON.stringify(opts.list ?? [older, copy, zwift]));
    const id = url.split("/activity/")[1];
    const rec = (opts.byId ?? { i100: zwift, i101: copy, i50: older })[id];
    return rec ? new Response(JSON.stringify(rec)) : new Response("x", { status: 404 });
  };
  return { fn, urls };
}

function valid(res: any) {
  expect(res.isError).toBeUndefined();
  expect(() => z.object(activityOutput).parse(res.structuredContent)).not.toThrow();
  expect(JSON.parse(res.content[0].text)).toEqual(res.structuredContent);
  return res.structuredContent;
}

describe("get_activity", () => {
  it("latest = newest non-duplicate, one list call", async () => {
    const f = fake();
    const s = valid(await activityTool(env, { id: "latest" }, f.fn, NOW));
    expect(s.detail).toBe("summary");
    expect(s.activity).toMatchObject({ id: "i100", name: "Race: Stage 3", start_local: "2026-11-29T18:00:00", is_duplicate: false });
    expect(f.urls.filter((u) => u.includes("/activities"))).toHaveLength(1);
    expect(f.urls.some((u) => u.includes("oldest=2026-11-16&newest=2026-11-30"))).toBe(true);
  });
  it("latest skips a duplicate even if it is the newest", async () => {
    const newerCopy = { ...copy, start_date_local: "2026-11-29T18:05:00", start_date: "2026-11-29T18:05:00Z" };
    const s = valid(await activityTool(env, { id: "latest" }, fake({ list: [older, zwift, newerCopy] }).fn, NOW));
    expect(s.activity.id).toBe("i100");
  });
  it("latest with no activities returns just as_of and detail", async () => {
    const s = valid(await activityTool(env, { id: "latest" }, fake({ list: [] }).fn, NOW));
    expect(s.activity).toBeUndefined();
  });
  it("by id: GETs the activity at the API root and flags a duplicate", async () => {
    const f = fake();
    const s = valid(await activityTool(env, { id: "i101" }, f.fn, NOW));
    expect(s.activity).toMatchObject({ id: "i101", is_duplicate: true, duplicate_of: "i100", source: "OAUTH_CLIENT" });
    expect(f.urls[0]).toBe("https://intervals.icu/api/v1/activity/i101");
    expect(f.urls.some((u) => u.includes("oldest=2026-11-28&newest=2026-11-30"))).toBe(true);
  });
  it("by id: a non-duplicate is not flagged; duplicate_of is omitted", async () => {
    const s = valid(await activityTool(env, { id: "i100" }, fake().fn, NOW));
    expect(s.activity.is_duplicate).toBe(false);
    expect("duplicate_of" in s.activity).toBe(false);
  });
  it("unknown id is a tool error", async () => {
    const res: any = await activityTool(env, { id: "nope" }, fake().fn, NOW);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("404");
  });
  it("summary maps the confirmed fields; IF stays a percentage", async () => {
    const a = valid(await activityTool(env, { id: "i100" }, fake().fn, NOW)).activity;
    expect(a).toMatchObject({
      type: "VirtualRide", moving_time_secs: 3600, distance_metres: 30000, elevation_metres: 250,
      avg_power_w: 220, normalised_power_w: 235, intensity_factor_pct: 82.5, variability_index: 1.07,
      training_load: 70, power_load: 70, hr_load: 65, eftp_w: 248, avg_hr: 150, max_hr: 180, avg_cadence: 90,
      decoupling_pct: 2.1, efficiency_factor: 1.5, wbal_max_depletion_joules: 12000, joules_above_ftp: 20000,
      power_zone_times: [{ zone: 1, secs: 600 }, { zone: 2, secs: 3000 }], sweet_spot_secs: 90, sweet_spot_pct: { min: 84, max: 97 }, hr_zone_times_secs: [100, 200, 300],
      interval_summary: ["2x 7m16s 251w"], source: "ZWIFT", is_race: true,
    });
  });
  it("summary leaves out fields the record does not have", async () => {
    const a = valid(await activityTool(env, { id: "i50" }, fake().fn, NOW)).activity;
    expect(a).toMatchObject({ id: "i50", name: "Easy spin", is_duplicate: false, is_race: false });
    for (const k of ["avg_power_w", "intensity_factor_pct", "power_zone_times", "rpe", "notes", "segments", "segments_unavailable", "source"]) {
      expect(k in a).toBe(false);
    }
  });
  it("rpe, feel and notes appear when present (ASSUMPTION names)", () => {
    const s: any = summariseActivity({ icu_rpe: 7, feel: 2, description: "Legs heavy" }, { isDuplicate: false });
    expect(s).toMatchObject({ rpe: 7, feel: 2, notes: "Legs heavy" });
  });
  it("full returns the raw record, with UTC timestamps made local", async () => {
    const a = valid(await activityTool(env, { id: "i100", detail: "full" }, fake().fn, NOW)).activity;
    expect(a.icu_intensity).toBe(82.5);
    expect(a.start_date).toBe("2026-11-29T18:00:00+00:00");
    expect("is_race" in a).toBe(false);
    expect(a.has_segments).toBe(true);
  });
  it("full is the raw record and makes no segments or streams call", async () => {
    const f = fake();
    const a = valid(await activityTool(env, { id: "i100", detail: "full" }, f.fn, NOW)).activity;
    expect("segments_raw" in a).toBe(false);
    expect(f.urls.some((u) => u.includes("/segments") || u.includes("/streams"))).toBe(false);
  });
  it("full makes no segments call when has_segments is not true", async () => {
    const f = fake();
    await activityTool(env, { id: "i50", detail: "full" }, f.fn, NOW);
    expect(f.urls.some((u) => u.includes("segments"))).toBe(false);
  });
});

describe("is_race", () => {
  it("is decided by name, case-insensitive, never by `race`", () => {
    expect(isRaceName("Race: Stage 3")).toBe(true);
    expect(isRaceName("zwift racing league - Div 2")).toBe(true);
    expect(isRaceName("Zwift - Group ride")).toBe(false);
    expect(isRaceName(undefined)).toBe(false);
    const s: any = summariseActivity({ name: "Zwift Racing League: Week 3", race: false }, { isDuplicate: false });
    expect(s.is_race).toBe(true);
    expect((summariseActivity({ name: "Social", race: true }, { isDuplicate: false }) as any).is_race).toBe(false);
  });
});

describe("power zones and sweet spot", () => {
  it("zones are numbers 1..7, SS is separate, and a record with no SS has no sweet_spot fields", () => {
    const ids = ["Z1", "Z2", "Z3", "Z4", "Z5", "Z6", "Z7", "SS"].map((id, i) => ({ id, secs: i * 10 }));
    const s: any = summariseActivity({ icu_zone_times: ids, icu_sweet_spot_min: 88, icu_sweet_spot_max: 94 }, { isDuplicate: false });
    expect(s.power_zone_times.map((z: any) => z.zone)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(s.power_zone_times[6]).toEqual({ zone: 7, secs: 60 });
    expect(s.sweet_spot_secs).toBe(70);
    expect(s.sweet_spot_pct).toEqual({ min: 88, max: 94 });
    const t: any = summariseActivity({ icu_zone_times: [{ id: "Z1", secs: 5 }] }, { isDuplicate: false });
    expect("sweet_spot_secs" in t && t.sweet_spot_secs !== undefined).toBe(false);
    expect(t.sweet_spot_pct).toBeUndefined();
  });
});

describe("mapSegments", () => {
  it("maps the confirmed live shape", () => {
    expect(mapSegments([{ id: 3562190602850755600, start_index: 461, end_index: 2367, name: "Loopin Lava", segment_id: 38132886, starred: false }]))
      .toEqual([{ name: "Loopin Lava", segment_id: 38132886, start_index: 461, end_index: 2367 }]);
  });
  it("is tolerant: wrapped list, alternative names, missing fields", () => {
    expect(mapSegments({ efforts: [{ segment_name: "A", start_index: 1, end_index: 2 }, { segment: { name: "B", id: 7 } }] })).toEqual([
      { name: "A", segment_id: undefined, start_index: 1, end_index: 2 },
      { name: "B", segment_id: 7, start_index: undefined, end_index: undefined },
    ]);
  });
  it("throws when it is not a list", () => {
    expect(() => mapSegments({ oops: 1 })).toThrow();
  });
});

describe("segments", () => {
  it("index range becomes time range, end index included, with stats from the streams", async () => {
    const f = fake();
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, f.fn, NOW)).activity;
    // indices 10..69 inclusive = 60 samples = 60 s at 1 Hz
    expect(a.segments).toEqual([{
      name: "The Grade", segment_id: 555, start_secs: 10, duration_secs: 60, distance_metres: 590,
      avg_watts: 300, normalised_power_w: 300, avg_hr: 150.3, max_hr: 170, stats_source: "streams (fallback)",
    }]);
    expect("decoupling_pct" in a.segments[0]).toBe(false); // under 10 minutes
    expect(f.urls).toContain("https://intervals.icu/api/v1/activity/i100/segments");
    expect(f.urls.filter((u) => u.includes("/streams"))).toHaveLength(1);
    expect("segments_unavailable" in a).toBe(false);
    expect("segment_stats_unavailable" in a).toBe(false);
  });
  it("a long segment (10 min or more) also gets decoupling", async () => {
    const seg = [{ name: "Long", segment_id: 1, start_index: 0, end_index: 699 }];
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ segments: seg }).fn, NOW)).activity;
    expect(a.segments[0].duration_secs).toBe(700);
    expect(a.segments[0]).toHaveProperty("decoupling_pct");
  });
  it("a segment with no power stream still gets time and HR", async () => {
    const noPower = streamsBody.filter((s) => s.type !== "watts");
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ streams: noPower }).fn, NOW)).activity;
    expect(a.segments[0]).toMatchObject({ name: "The Grade", duration_secs: 60, avg_hr: 150.3 });
    expect("avg_watts" in a.segments[0]).toBe(false);
    expect("normalised_power_w" in a.segments[0]).toBe(false);
  });
  it("indices outside the streams: name only; an end past the ride is pulled back", async () => {
    const seg = [
      { name: "Gone", segment_id: 1, start_index: 5000, end_index: 6000 },
      { name: "Edge", segment_id: 2, start_index: 990, end_index: 5000 },
      { name: "NoIdx", segment_id: 3 },
    ];
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ segments: seg }).fn, NOW)).activity;
    expect(a.segments[0]).toEqual({ name: "Gone", segment_id: 1 });
    expect(a.segments[1]).toMatchObject({ name: "Edge", start_secs: 990, duration_secs: 10 });
    expect(a.segments[2]).toEqual({ name: "NoIdx", segment_id: 3 });
  });
  it("streams failure still returns the names, flagged segment_stats_unavailable", async () => {
    for (const streamsStatus of [404, 500]) {
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ streamsStatus }).fn, NOW)).activity;
      expect(a.segments).toEqual([{ name: "The Grade", segment_id: 555 }]);
      expect(a.segment_stats_unavailable).toBe(true);
      expect("segments_unavailable" in a).toBe(false);
      expect(a.name).toBe("Race: Stage 3");
    }
  });
  it("caps at 20 segments and says how many there were", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ name: `S${i}`, segment_id: i, start_index: i * 10, end_index: i * 10 + 20 }));
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ segments: many }).fn, NOW)).activity;
    expect(a.segments).toHaveLength(MAX_SEGMENTS);
    expect(a.segments[19].name).toBe("S19");
    expect(a.segments_total).toBe(25);
  });
  describe("via interval-stats (#47)", () => {
    const SEG_STATS = {
      average_watts: 301, weighted_average_watts: 305, max_watts: 520, intensity: 98, average_gradient: 6.5, wbal_start: 18000, wbal_end: 9000,
      average_heartrate: 160, max_heartrate: 172, decoupling: 9.9, distance: 600,
    };
    const statsUrls = (f: { urls: string[] }) => f.urls.filter((u) => u.includes("/interval-stats"));
    it("uses intervals.icu's numbers, adds W' balance and the rest, keeps every old field", async () => {
      const f = fake({ stats: SEG_STATS });
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, f.fn, NOW)).activity;
      expect(a.segments).toEqual([{
        name: "The Grade", segment_id: 555, start_secs: 10, duration_secs: 60, distance_metres: 590, // time and distance still from the streams
        avg_watts: 301, normalised_power_w: 305, avg_hr: 160, max_hr: 172,                              // under 10 minutes: no decoupling
        wbal_start: 18000, wbal_end: 9000, max_watts: 520, intensity: 98, average_gradient: 6.5, stats_source: "interval-stats",
      }]);
      expect(statsUrls(f)).toEqual(["https://intervals.icu/api/v1/activity/i100/interval-stats?start_index=10&end_index=69"]);
      expect("segment_stats_unavailable" in a).toBe(false);
    });
    it("a segment of 10 minutes or more takes decoupling from interval-stats", async () => {
      const seg = [{ name: "Long", segment_id: 1, start_index: 0, end_index: 699 }];
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ segments: seg, stats: SEG_STATS }).fn, NOW)).activity;
      expect(a.segments[0]).toMatchObject({ duration_secs: 700, decoupling_pct: 9.9, stats_source: "interval-stats" });
    });
    it("streams down but interval-stats up: still has the numbers (start and length from the indices)", async () => {
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ stats: SEG_STATS, streamsStatus: 500 }).fn, NOW)).activity;
      expect(a.segments[0]).toMatchObject({ start_secs: 10, duration_secs: 60, distance_metres: 600, avg_watts: 301, wbal_end: 9000 });
      expect("segment_stats_unavailable" in a).toBe(false);
    });
    it("both down: names only and segment_stats_unavailable", async () => {
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ streamsStatus: 500 }).fn, NOW)).activity;
      expect(a.segments).toEqual([{ name: "The Grade", segment_id: 555 }]);
      expect(a.segment_stats_unavailable).toBe(true);
    });
    it("if the first interval-stats call fails the others are not made (1 request wasted, not 15)", async () => {
      const many = Array.from({ length: 20 }, (_, i) => ({ name: `S${i}`, segment_id: i, start_index: i * 10, end_index: i * 10 + 20 }));
      const f = fake({ segments: many, statsStatus: 500 });
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, f.fn, NOW)).activity;
      expect(statsUrls(f)).toHaveLength(1);
      expect(a.segments).toHaveLength(20);
      expect(a.segments.every((s: any) => s.stats_source === "streams (fallback)")).toBe(true);
    });
    it("20 segments: at most 15 interval-stats calls, the rest from the streams; whole call stays under 50 requests", async () => {
      const many = Array.from({ length: 25 }, (_, i) => ({ name: `S${i}`, segment_id: i, start_index: i * 10, end_index: i * 10 + 20 }));
      const f = fake({ segments: many, stats: SEG_STATS });
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, f.fn, NOW)).activity;
      expect(statsUrls(f)).toHaveLength(15);
      expect(a.segments).toHaveLength(20);
      expect(a.segments.slice(0, 15).every((s: any) => s.stats_source === "interval-stats")).toBe(true);
      expect(a.segments.slice(15).every((s: any) => s.stats_source === "streams (fallback)" && s.avg_watts > 0)).toBe(true);
      expect(f.urls.length).toBeLessThan(25); // activity + duplicate list + segments + streams + 15
    });
    it("one failing segment call falls back for that segment only", async () => {
      const two = [
        { name: "A", segment_id: 1, start_index: 10, end_index: 69 },
        { name: "B", segment_id: 2, start_index: 100, end_index: 159 },
      ];
      const f = fake({ segments: two, stats: SEG_STATS });
      const inner = f.fn;
      const fn = async (url: string) => (url.includes("start_index=100&") ? new Response("x", { status: 500 }) : inner(url));
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fn, NOW)).activity;
      expect(a.segments.map((s: any) => s.stats_source)).toEqual(["interval-stats", "streams (fallback)"]);
    });
  });
  it("no segments in the answer: no streams call", async () => {
    const f = fake({ segments: [] });
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, f.fn, NOW)).activity;
    expect(a.segments ?? []).toEqual([]); // empty lists are dropped from the answer
    expect(f.urls.some((u) => u.includes("/streams"))).toBe(false);
  });
  it("are not requested when has_segments is not true", async () => {
    const f = fake();
    const a = valid(await activityTool(env, { id: "i50", include_segments: true }, f.fn, NOW)).activity;
    expect(f.urls.some((u) => u.includes("segments") || u.includes("streams"))).toBe(false);
    expect("segments" in a).toBe(false);
    expect("segments_unavailable" in a).toBe(false);
  });
  it("404 or any failure of the segment list gives segments_unavailable, not an error", async () => {
    for (const segStatus of [404, 500]) {
      const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ segStatus }).fn, NOW)).activity;
      expect(a.segments_unavailable).toBe(true);
      expect("segments" in a).toBe(false);
      expect(a.name).toBe("Race: Stage 3");
    }
  });
  it("an unreadable segments body is also segments_unavailable", async () => {
    const a = valid(await activityTool(env, { id: "i100", include_segments: true }, fake({ segments: { oops: 1 } }).fn, NOW)).activity;
    expect(a.segments_unavailable).toBe(true);
  });
});

// Fixture shaped from the OpenAPI IntervalsDTO (Interval / IntervalGroup): an FTP-test style session.
const intervalsBody = {
  id: "i100", analyzed: "2026-11-29T19:05:00Z",
  icu_intervals: [
    { id: 1, type: "WORK", label: "Warm up", start_index: 0, start_time: 0, end_time: 600, moving_time: 600, average_watts: 150, intensity: 60, zone: 2, wbal_start: 20000, wbal_end: 20000, junk_field: 1 },
    { id: 2, type: "RECOVERY", label: "Rest", start_time: 600, end_time: 700, moving_time: 100, average_watts: 90 },
    { id: 3, type: "WORK", label: "20 min test", start_time: 700, end_time: 1900, moving_time: 1200, average_watts: 262, max_watts: 410,
      weighted_average_watts: 264, intensity: 105, average_heartrate: 168, max_heartrate: 178, average_cadence: 92, decoupling: 3.2,
      wbal_start: 20000, wbal_end: 4000, zone: 5 },
  ],
  icu_groups: [{ id: "g1", count: 1, moving_time: 1200, average_watts: 262, weighted_average_watts: 264, average_heartrate: 168 }],
};
// By id the intervals come in the same GET (activity/{id}?intervals=true); "latest" still reads them from /intervals.
function fakeIv(opts: { status?: number; body?: any } = {}) {
  const urls: string[] = [];
  const base = fake();
  const fn = async (url: string) => {
    urls.push(url);
    if (url.endsWith("/intervals")) return opts.status ? new Response("x", { status: opts.status }) : new Response(JSON.stringify(opts.body ?? intervalsBody));
    if (url.endsWith("?intervals=true")) return new Response(JSON.stringify({ ...zwift, ...(opts.body ?? intervalsBody) }));
    return base.fn(url);
  };
  return { fn, urls };
}

describe("get_activity include_intervals", () => {
  it("off by default: no intervals call and no interval fields", async () => {
    const f = fakeIv();
    const a = valid(await activityTool(env, { id: "i100" }, f.fn, NOW)).activity;
    expect(f.urls.some((u) => u.endsWith("/intervals") || u.includes("intervals=true"))).toBe(false);
    expect("intervals" in a || "interval_groups" in a || "intervals_unavailable" in a).toBe(false);
    expect(a.interval_summary).toEqual(["2x 7m16s 251w"]);
  });
  it("on: work intervals with full detail, recoveries dropped, groups included, existing fields kept", async () => {
    const f = fakeIv();
    const a = valid(await activityTool(env, { id: "i100", include_intervals: true }, f.fn, NOW)).activity;
    expect(f.urls.filter((u) => u.includes("/activity/i100"))).toEqual(["https://intervals.icu/api/v1/activity/i100?intervals=true"]);
    expect(a.intervals.map((i: any) => i.label)).toEqual(["Warm up", "20 min test"]);
    expect(a.intervals[1]).toEqual({
      type: "WORK", label: "20 min test", start_time: 700, end_time: 1900, moving_time: 1200, average_watts: 262, max_watts: 410,
      weighted_average_watts: 264, intensity: 105, average_heartrate: 168, max_heartrate: 178, average_cadence: 92, decoupling: 3.2,
      wbal_start: 20000, wbal_end: 4000, zone: 5,
    });
    expect("junk_field" in a.intervals[0]).toBe(false);
    expect(a.interval_groups).toEqual([{ id: "g1", count: 1, moving_time: 1200, average_watts: 262, weighted_average_watts: 264, average_heartrate: 168 }]);
    expect(a.name).toBe("Race: Stage 3");
    expect(a.segments).toBeUndefined(); // segments are opt-in
    expect("intervals_unavailable" in a).toBe(false);
  });
  it("long lists are cut at MAX_INTERVALS and intervals_total says so", async () => {
    const many = Array.from({ length: MAX_INTERVALS + 5 }, (_, i) => ({ type: "WORK", label: `r${i}`, average_watts: 300 }));
    const a = valid(await activityTool(env, { id: "i100", include_intervals: true }, fakeIv({ body: { icu_intervals: many } }).fn, NOW)).activity;
    expect(a.intervals).toHaveLength(MAX_INTERVALS);
    expect(a.intervals_total).toBe(MAX_INTERVALS + 5);
  });
  it('"latest" has no id to GET yet, so it still reads the intervals with one /intervals call; any failure gives intervals_unavailable', async () => {
    const ok = fakeIv();
    const a0 = valid(await activityTool(env, { id: "latest", include_intervals: true }, ok.fn, NOW)).activity;
    expect(ok.urls.filter((u) => u.endsWith("/activity/i100/intervals"))).toHaveLength(1);
    expect(a0.intervals).toHaveLength(2);
    for (const f of [fakeIv({ status: 404 }), fakeIv({ status: 500 }), fakeIv({ body: [1, 2] })]) {
      const a = valid(await activityTool(env, { id: "latest", include_intervals: true }, f.fn, NOW)).activity;
      expect(a.intervals_unavailable).toBe(true);
      expect("intervals" in a).toBe(false);
      expect(a.name).toBe("Race: Stage 3");
      expect(a.avg_power_w).toBe(220);
    }
  });
  it("an ?intervals=true answer without icu_intervals falls back to the separate /intervals call", async () => {
    const base = fakeIv();
    const urls: string[] = [];
    const fn = async (u: string) => { urls.push(u); return u.endsWith("?intervals=true") ? new Response(JSON.stringify(zwift)) : base.fn(u); };
    const a = valid(await activityTool(env, { id: "i100", include_intervals: true }, fn, NOW)).activity;
    expect(urls.filter((u) => u.endsWith("/activity/i100/intervals"))).toHaveLength(1);
    expect(a.intervals.map((i: any) => i.label)).toEqual(["Warm up", "20 min test"]);
  });
  it("a failing ?intervals=true GET (500) degrades to plain GET + /intervals, output identical; 404 still errors", async () => {
    const base = fakeIv();
    const urls: string[] = [];
    const mk = (status: number) => async (u: string) => { urls.push(u); return u.endsWith("?intervals=true") ? new Response("x", { status }) : base.fn(u); };
    const want = valid(await activityTool(env, { id: "i100", include_intervals: true }, base.fn, NOW)).activity;
    const a = valid(await activityTool(env, { id: "i100", include_intervals: true }, mk(500), NOW)).activity;
    expect(a).toEqual(want);
    expect(urls).toContain("https://intervals.icu/api/v1/activity/i100");
    expect(urls).toContain("https://intervals.icu/api/v1/activity/i100/intervals");
    const nf: any = await activityTool(env, { id: "i100", include_intervals: true }, mk(404), NOW);
    expect(nf.isError).toBe(true);
  });
  it("detail full does not ask for intervals and returns the record as it is", async () => {
    const f = fakeIv();
    await activityTool(env, { id: "i100", detail: "full", include_intervals: true }, f.fn, NOW);
    expect(f.urls.some((u) => u.includes("intervals=true") || u.endsWith("/intervals"))).toBe(false);
  });
});

// Requests made per call (one fake fetch counts them). Before this change: by id = 1 activity + 1 list, +1 segments
// +1 streams +1 stats per segment when has_segments, +1 /intervals when asked.
describe("get_activity request counts", () => {
  const count = async (args: any) => { const f = fakeIv(); await activityTool(env, { id: "i100", ...args }, f.fn, NOW); return f.urls; };
  it("summary of a ride with segments: 2 requests (was 4: segments, streams, 1 stats call per segment)", async () => {
    expect(await count({})).toHaveLength(2);
  });
  it("include_segments: 2 + segments + streams + 1 stats call for the one segment = 5", async () => {
    expect(await count({ include_segments: true })).toHaveLength(5);
  });
  it("include_intervals: still 2 (was 3 before the second GET was dropped, 5 with segments)", async () => {
    expect(await count({ include_intervals: true })).toHaveLength(2);
  });
  it("the duplicate-check list asks only for the fields the duplicate rules read", async () => {
    const urls = await count({});
    const list = urls.find((u) => u.includes("/athlete/i0/activities?"))!;
    const fields = decodeURIComponent(new URL(list).searchParams.get("fields") ?? "").split(",");
    expect(fields.sort()).toEqual([...DUPLICATE_FIELDS].sort());
  });
  it('"latest" keeps whole records (it summarises from the list)', async () => {
    const f = fake();
    await activityTool(env, { id: "latest" }, f.fn, NOW);
    expect(f.urls).toHaveLength(1);
    expect(f.urls[0]).not.toContain("fields=");
  });
});

// ---------------------------------------------------------------------------------------------
// get_activity best_efforts (issue #49). Schema-shaped fixtures: BestEfforts {efforts: [Effort]} and Interval.
// ---------------------------------------------------------------------------------------------
describe("get_activity best_efforts", () => {
  // Effort: start_index, end_index, average, duration, distance. 1200 s effort starts at index 600 (10 min into the ride).
  const effort = (secs: number, start: number, avg: number) => ({ efforts: [{ start_index: start, end_index: start + secs - 1, average: avg, duration: secs, distance: 1 }] });
  const stats = { average_heartrate: 168, max_heartrate: 181, decoupling: 2.46, average_watts: 262 };

  function fakeBe(o: { be?: Record<number, any>; beStatus?: Record<number, number>; stats?: any; statsStatus?: number } = {}) {
    const urls: string[] = [];
    const base = fake();
    const fn = async (url: string) => {
      urls.push(url);
      const m = /\/best-efforts\?stream=watts&duration=(\d+)&count=1$/.exec(url);
      if (m) {
        const d = Number(m[1]);
        if (o.beStatus?.[d]) return new Response("x", { status: o.beStatus[d] });
        return new Response(JSON.stringify((o.be ?? { 60: effort(60, 100, 410), 1200: effort(1200, 600, 262.4) })[d] ?? { efforts: [] }));
      }
      if (url.includes("/interval-stats")) return o.statsStatus ? new Response("x", { status: o.statsStatus }) : new Response(JSON.stringify(o.stats ?? stats));
      return base.fn(url);
    };
    return { fn, urls };
  }
  const run = async (f: ReturnType<typeof fakeBe>, best_efforts?: number[]) =>
    valid(await activityTool(env, { id: "i100", best_efforts }, f.fn, NOW)).activity;

  it("off by default: no best-efforts or interval-stats call, no new fields", async () => {
    const f = fakeBe();
    const a = await run(f);
    // (the segment of the fixture still makes its own interval-stats call, for indices 10 to 69)
    expect(f.urls.some((u) => u.includes("best-efforts"))).toBe(false);
    expect(f.urls.filter((u) => u.includes("interval-stats")).every((u) => u.includes("start_index=10&end_index=69"))).toBe(true);
    expect("best_efforts" in a || "best_efforts_unavailable" in a).toBe(false);
    const empty = await run(fakeBe(), []);
    expect("best_efforts" in empty).toBe(false);
  });
  it("on: best power, start time, HR and decoupling (10 min+ only), existing fields kept", async () => {
    const f = fakeBe();
    const a = await run(f, [1200, 60]);
    expect(a.best_efforts).toEqual([
      { secs: 60, watts: 410, start_secs: 100, start_local: "2026-11-29T18:01:40", avg_hr: 168, max_hr: 181 },
      { secs: 1200, watts: 262.4, start_secs: 600, start_local: "2026-11-29T18:10:00", avg_hr: 168, max_hr: 181, decoupling: 2.5 },
    ]);
    expect(f.urls.some((u) => u.endsWith("interval-stats?start_index=600&end_index=1799"))).toBe(true);
    expect(f.urls.some((u) => u.includes("/streams"))).toBe(false); // no segments call (opt-in), and best efforts need none here
    expect(a.name).toBe("Race: Stage 3");
    expect("best_efforts_unavailable" in a).toBe(false);
  });
  it("interval-stats failing falls back to the streams maths, fetched once", async () => {
    const f = fakeBe({ statsStatus: 500 });
    const a = await run(f, [60, 1200]);
    // streams: watts 200 (300 in 10..69), HR 150 (170 at 69). The 60 s effort at index 100 is all 200 W / 150 bpm.
    expect(a.best_efforts[0]).toMatchObject({ secs: 60, watts: 410, avg_hr: 150, max_hr: 150, start_secs: 100 });
    expect("decoupling" in a.best_efforts[0]).toBe(false);
    expect(a.best_efforts[1]).toMatchObject({ secs: 1200, avg_hr: 150 });
    expect(a.best_efforts[1].hr_unavailable).toBeUndefined();
    expect(f.urls.filter((u) => u.includes("/streams"))).toHaveLength(1); // shared by both best efforts (segments are opt-in)
  });
  it("interval-stats and streams both failing keeps the power with hr_unavailable", async () => {
    const f = fakeBe({ statsStatus: 500 });
    const a = valid(await activityTool(env, { id: "i100", best_efforts: [60] }, async (u: string) => (u.includes("/streams") ? new Response("x", { status: 500 }) : f.fn(u)), NOW)).activity;
    expect(a.best_efforts).toEqual([{ secs: 60, watts: 410, start_secs: 100, start_local: "2026-11-29T18:01:40", hr_unavailable: true }]);
  });
  it("a ride shorter than a duration says too_short; one failed search says unavailable; the rest still work", async () => {
    const a = await run(fakeBe({ beStatus: { 300: 500 } }), [60, 300, 7200]);
    expect(a.best_efforts[0].watts).toBe(410);
    expect(a.best_efforts[1]).toEqual({ secs: 300, unavailable: true });
    expect(a.best_efforts[2]).toEqual({ secs: 7200, too_short: true });
    expect("best_efforts_unavailable" in a).toBe(false);
  });
  it("every search failing, or an odd answer, gives best_efforts_unavailable and the normal output, never an error", async () => {
    for (const f of [fakeBe({ beStatus: { 60: 404, 1200: 404 } }), fakeBe({ be: { 60: [1], 1200: "x" } })]) {
      const a = await run(f, [60, 1200]);
      expect(a.best_efforts_unavailable).toBe(true);
      expect("best_efforts" in a).toBe(false);
      expect(a.avg_power_w).toBe(220);
    }
  });
  it("a ride whose stream_types has no watts is unavailable without any call", async () => {
    const f = fakeBe();
    const a = valid(await activityTool(env, { id: "i101", best_efforts: [60] }, f.fn, NOW)).activity;
    expect(a.best_efforts_unavailable).toBe(true);
    expect(f.urls.some((u) => u.includes("best-efforts"))).toBe(false);
  });
  it("durations are cleaned: duplicates and rubbish dropped, sorted, at most 5", async () => {
    const f = fakeBe();
    await run(f, [300, 60, 60, -5, 0, 120, 180, 240, 1200, 99999]);
    const asked = f.urls.filter((u) => u.includes("best-efforts")).map((u) => Number(/duration=(\d+)/.exec(u)![1]));
    expect(asked.sort((a, b) => a - b)).toEqual([60, 120, 180, 240, 300]);
  });
});
