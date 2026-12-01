// Athlete settings read from recent activities (fake data, no network).
import { describe, expect, it } from "vitest";
import { buildSettings, getSportSettings, settingsFromActivities } from "../src/settings";
import { snapshotTool } from "../src/tools";

const NOW = new Date("2026-11-30T12:00:00Z");
const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

const base = { icu_hr_zones: [129, 146, 160, 172, 185], icu_power_zones: [55, 75, 90, 105, 999], lthr: 168, athlete_max_hr: 190, icu_resting_hr: 48 };
const ride = (id: string, type: string, day: string, extra: object = {}) => ({
  id, type, name: id, stream_types: ["time", "watts", "latlng"], device_watts: true,
  start_date: `${day}T08:00:00Z`, start_date_local: `${day}T08:00:00`, elapsed_time: 3600, ...base, ...extra,
});

describe("settingsFromActivities", () => {
  it("takes the latest activity of each sport", () => {
    const s = settingsFromActivities([
      ride("old", "Ride", "2026-11-20", { icu_ftp: 240 }),
      ride("new", "Ride", "2026-11-28", { icu_ftp: 250 }),
      ride("run", "Run", "2026-11-26", { icu_ftp: 300, icu_weight: 70 }),
    ]);
    expect(s.sports.Ride?.ftp).toBe(250);
    expect(s.sports.Ride?.source_activity).toEqual({ id: "new", date: "2026-11-28" });
    expect(s.sports.Run?.ftp).toBe(300);
    expect(s.missing_sports).toEqual(["VirtualRide"]);
  });

  it("skips a duplicate even if it is the newest", () => {
    const real = ride("real", "VirtualRide", "2026-11-28", { icu_ftp: 250 });
    const copy = {
      id: "copy", type: "VirtualRide", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"],
      start_date: "2026-11-28T08:01:00Z", start_date_local: "2026-11-28T08:01:00", elapsed_time: 3500, icu_ftp: 999,
    };
    expect(settingsFromActivities([copy, real]).sports.VirtualRide?.ftp).toBe(250);
  });

  it("turns zone boundaries into zones and power % into watts", () => {
    const s = settingsFromActivities([ride("a", "Ride", "2026-11-28", { icu_ftp: 200 })]).sports.Ride!;
    expect(s.hr_zones![0]).toEqual({ zone: 1, from: 0, to: 129 });
    expect(s.hr_zones![1]).toEqual({ zone: 2, from: 129, to: 146 });
    expect(s.power_zones![0]).toMatchObject({ zone: 1, from_pct: 0, to_pct: 55, from_watts: 0, to_watts: 110 });
    expect(s.power_zones![3]).toMatchObject({ from_pct: 90, to_pct: 105, from_watts: 180, to_watts: 210 });
    // The 999 % last zone has no upper limit.
    expect(s.power_zones![4].to_pct).toBeUndefined();
    expect(s.power_zones![4].to_watts).toBeUndefined();
    expect(s.power_zones![4].from_watts).toBe(210);
  });

  it("weight is the most recent icu_weight; missing fields are omitted", () => {
    const s = settingsFromActivities([
      ride("r", "Ride", "2026-11-25", { icu_ftp: 250, icu_weight: 80 }),
      { id: "n", type: "Run", start_date_local: "2026-11-29T07:00:00", start_date: "2026-11-29T07:00:00Z", icu_weight: 79.4 },
    ]);
    expect(s.weight).toBe(79.4);
    const run = s.sports.Run!;
    expect(run.ftp).toBeUndefined();
    expect(run.lthr).toBeUndefined();
    expect(run.hr_zones).toBeUndefined();
    expect(run.power_zones).toBeUndefined();
  });

  it("no power zones in watts without an FTP; no activities lists all sports missing", () => {
    const noFtp = settingsFromActivities([ride("a", "Ride", "2026-11-28")]).sports.Ride!;
    expect(noFtp.power_zones![0].to_pct).toBe(55);
    expect(noFtp.power_zones![0].to_watts).toBeUndefined();
    expect(settingsFromActivities([])).toEqual({ weight: undefined, sports: {}, missing_sports: ["VirtualRide", "Ride", "Run"] });
  });
});

describe("get_snapshot settings", () => {
  it("is in the tool output, and the tool output still has stripped empties", async () => {
    const acts = [ride("a", "Ride", "2026-11-28", { icu_ftp: 200, icu_weight: 78 })];
    const f = async (u: string) => new Response(JSON.stringify(u.includes("/activities") ? acts : u.includes("/wellness/") ? {} : []));
    const res: any = await snapshotTool(env, f, NOW);
    const s = res.structuredContent.settings;
    expect(s.weight).toBe(78);
    expect(s.sports.Ride.ftp).toBe(200);
    expect(s.missing_sports).toEqual(["VirtualRide", "Run"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Issue #45: sport-settings (fixtures shaped from the SportSettings schema in docs/intervals-openapi.json)
// ---------------------------------------------------------------------------------------------
const entry = (types: string[], extra: object = {}) => ({
  id: 1, athlete_id: "i0", types, ftp: 263, indoor_ftp: 257, w_prime: 20000, p_max: 900, lthr: 163, max_hr: 186,
  power_zones: [55, 75, 90, 105, 120, 150, 999], power_zone_names: ["Z1", "Z2", "Z3", "Z4", "Z5", "Z6", "Z7"],
  hr_zones: [129, 143, 150, 160, 164, 169, 178], hr_zone_names: ["Z1", "Z2", "Z3", "Z4", "Z5", "Z6", "Z7"],
  sweet_spot_min: 84, sweet_spot_max: 97, threshold_pace: 3.8, pace_units: "MINS_KM",
  updated: "2026-12-01T09:30:00", ...extra,
});
const SPORT = [entry(["Ride", "VirtualRide"]), entry(["Run"], { ftp: undefined, indoor_ftp: undefined, lthr: 170, threshold_pace: 4.1 })];
const acts = [ride("a", "Ride", "2026-11-28", { icu_ftp: 250, icu_weight: 78, lthr: 160 })];
const fetchWith = (sport: () => Response) => async (u: string) =>
  u.includes("sport-settings") ? sport() : new Response(JSON.stringify(u.includes("/activities") ? acts : u.includes("/wellness/") ? {} : []));

describe("buildSettings (sport-settings)", () => {
  it("ftp is outdoor and indoor_ftp is indoor, both reported, with the new fields", () => {
    const s: any = buildSettings(acts, SPORT);
    expect(s.source).toBe("sport-settings");
    expect(s.sport_settings_unavailable).toBeUndefined();
    const ride = s.sports.Ride;
    expect(ride).toMatchObject({ ftp: 263, indoor_ftp: 257, lthr: 163, max_hr: 186, w_prime: 20000, p_max: 900, sweet_spot_min: 84, sweet_spot_max: 97 });
    expect(ride.types).toEqual(["Ride", "VirtualRide"]);
    expect(ride.power_zone_names[0]).toBe("Z1");
    expect(ride.hr_zones[1]).toEqual({ zone: 2, from: 129, to: 143 });
    // Watts: zone 4 (90-105 %) from outdoor 263 and from indoor 257.
    expect(ride.power_zones[3]).toMatchObject({ from_pct: 90, to_pct: 105, from_watts: 237, to_watts: 276, from_watts_indoor: 231, to_watts_indoor: 270 });
    expect(ride.updated).toBe("2026-12-01T09:30:00+00:00");
    // VirtualRide shares the entry (matched through `types`).
    expect(s.sports.VirtualRide).toMatchObject({ ftp: 263, indoor_ftp: 257 });
  });

  it("keeps the old fields: resting_hr, weight and source_activity still come from the activity", () => {
    const s: any = buildSettings([ride("a", "Ride", "2026-11-28", { icu_weight: 78 })], SPORT);
    expect(s.weight).toBe(78);
    expect(s.sports.Ride.resting_hr).toBe(48);
    expect(s.sports.Ride.source_activity).toEqual({ id: "a", date: "2026-11-28" });
    expect(s.sports.Run.threshold_pace).toBe(4.1);
    expect(s.sports.Run.indoor_ftp).toBeUndefined();
    expect(s.missing_sports).toEqual([]);
  });

  it("an indoor_ftp of 0 or missing means 'not set'", () => {
    const s: any = buildSettings(acts, [entry(["Ride"], { indoor_ftp: 0 })]);
    expect(s.sports.Ride.indoor_ftp).toBeUndefined();
    expect(s.sports.Ride.power_zones[0].from_watts_indoor).toBeUndefined();
  });

  it("falls back to the activities (flagged) when sport-settings is missing or matches nothing", () => {
    for (const bad of [undefined, [], [entry(["Swim"])]]) {
      const s: any = buildSettings(acts, bad as any);
      expect(s.source).toBe("activities (fallback)");
      expect(s.sport_settings_unavailable).toBe(true);
      expect(s.sports.Ride.ftp).toBe(250);
      expect(s.sports.Ride.indoor_ftp).toBeUndefined();
    }
  });
});

describe("getSportSettings (one cached call, never throws)", () => {
  const cacheOf = () => {
    const store = new Map<string, Response>();
    return {
      store,
      match: async (r: Request) => store.get(r.url)?.clone(),
      put: async (r: Request, res: Response) => void store.set(r.url, res),
    } as any;
  };

  it("fetches once, then serves from the cache", async () => {
    let calls = 0;
    const f = async () => (calls++, new Response(JSON.stringify(SPORT)));
    const cache = cacheOf();
    expect(await getSportSettings(env, f, cache)).toHaveLength(2);
    expect(await getSportSettings(env, f, cache)).toHaveLength(2);
    expect(calls).toBe(1);
  });

  it("returns undefined (and caches nothing) on an HTTP error, a thrown error or an empty answer", async () => {
    const cache = cacheOf();
    expect(await getSportSettings(env, async () => new Response("no", { status: 500 }), cache)).toBeUndefined();
    expect(await getSportSettings(env, async () => { throw new Error("network"); }, cache)).toBeUndefined();
    expect(await getSportSettings(env, async () => new Response("[]"), cache)).toBeUndefined();
    expect(cache.store.size).toBe(0);
  });
});

// Each test uses its own athlete id because the real cache (caches.default) may exist in the test runtime and is keyed by athlete.
describe("get_snapshot settings with sport-settings", () => {
  it("success: sport-settings values, source and updated", async () => {
    const res: any = await snapshotTool({ ...env, INTERVALS_ATHLETE_ID: "i-ok" }, fetchWith(() => new Response(JSON.stringify(SPORT))), NOW);
    const s = res.structuredContent.settings;
    expect(s.source).toBe("sport-settings");
    expect(s.sport_settings_unavailable).toBeUndefined();
    expect(s.sports.Ride).toMatchObject({ ftp: 263, indoor_ftp: 257, lthr: 163 });
    expect(s.sports.Ride.updated).toBeTypeOf("string");
    expect(s.sports.VirtualRide.indoor_ftp).toBe(257);
  });

  it("failure: the tool still works from activities and flags it", async () => {
    const res: any = await snapshotTool({ ...env, INTERVALS_ATHLETE_ID: "i-fail" }, fetchWith(() => new Response("boom", { status: 500 })), NOW);
    expect(res.isError).toBeUndefined();
    const s = res.structuredContent.settings;
    expect(s.source).toBe("activities (fallback)");
    expect(s.sport_settings_unavailable).toBe(true);
    expect(s.sports.Ride.ftp).toBe(250);
  });
});
