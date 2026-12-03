// Duplicate detection: pure rule tests plus the tool layer (fake data, no network).
import { describe, expect, it } from "vitest";
import { findDuplicates, isHealthFit, isProbableDuplicate, overlapShare, splitDuplicates } from "../src/duplicates";
import { listActivitiesTool, snapshotTool, toolDescriptions } from "../src/tools";
import { buildSnapshot } from "../src/snapshot";

const getSnapshot = async (...args: Parameters<typeof buildSnapshot>) => (await buildSnapshot(...args)).snapshot;

const NOW = new Date("2026-11-30T12:00:00Z");
const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };

const zwift = {
  id: "z1", name: "Zwift Race", type: "VirtualRide", source: "ZWIFT", trainer: true, distance: 30000,
  start_date: "2026-11-28T18:00:00Z", start_date_local: "2026-11-28T18:00:00", elapsed_time: 3600, moving_time: 3500,
  icu_average_watts: 230, average_heartrate: 160, icu_training_load: 80,
};
const healthfitIndoor = {
  id: "h1", name: "Indoor Cycling", type: "Ride", oauth_client_name: "HealthFit", trainer: true, distance: 0,
  start_date: "2026-11-28T18:01:00Z", start_date_local: "2026-11-28T18:01:00", elapsed_time: 3500,
  average_heartrate: 158, icu_training_load: 22,
};
const garmin = {
  id: "g1", name: "Garmin Ride", type: "Ride", source: "GARMIN_CONNECT", trainer: false, distance: 50000, has_gps: true,
  start_date: "2026-11-29T08:00:00Z", start_date_local: "2026-11-29T08:00:00", elapsed_time: 7200,
  icu_average_watts: 200, average_heartrate: 140, icu_training_load: 90,
};
const healthfitOutdoor = {
  id: "h2", name: "Outdoor Cycling", type: "Ride", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit",
  start_date: "2026-11-29T08:02:00Z", start_date_local: "2026-11-29T08:02:00", elapsed_time: 7100,
  average_heartrate: 138, icu_training_load: 60,
};

// Realistic fixtures shaped like real intervals.icu records (confirmed fields, 30 Nov 2026).
const realZwift = {
  id: "i1", name: "Zwift - Watopia", type: "VirtualRide", source: "ZWIFT", trainer: true, device_watts: true,
  stream_types: ["time", "watts", "heartrate", "cadence", "distance", "latlng", "velocity_smooth", "altitude"],
  start_date: "2026-11-27T17:00:00Z", start_date_local: "2026-11-27T17:00:00", elapsed_time: 3600, icu_training_load: 75,
};
const realHealthFitDup = {
  id: "i2", name: "Indoor Cycling", type: "Ride", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit", device_name: "iPhone15,2",
  trainer: true, device_watts: null, stream_types: ["time", "heartrate"],
  start_date: "2026-11-27T17:01:00Z", start_date_local: "2026-11-27T17:01:00", elapsed_time: 3550, icu_training_load: 30,
};
const realGarmin = {
  id: "i3", name: "Morning Ride", type: "Ride", source: "GARMIN_CONNECT", trainer: false, device_watts: false,
  stream_types: ["time", "heartrate", "latlng", "altitude", "distance"],
  start_date: "2026-11-26T08:00:00Z", start_date_local: "2026-11-26T08:00:00", elapsed_time: 5400, icu_training_load: 70,
};
const realGarminDup = {
  id: "i4", name: "Cycling", type: "VirtualRide", source: "OAUTH_CLIENT", oauth_client_name: "HealthFit", device_name: "iPhone15,2",
  trainer: true, device_watts: null, stream_types: ["time", "heartrate"],
  start_date: "2026-11-26T08:01:00Z", start_date_local: "2026-11-26T08:01:00", elapsed_time: 5350, icu_training_load: 40,
};
const realIndoorTrainer = {
  id: "i5", name: "Trainer Road", type: "VirtualRide", source: "STRAVA", trainer: true, device_watts: true,
  stream_types: ["time", "watts", "heartrate", "cadence"],
  start_date: "2026-11-26T08:10:00Z", start_date_local: "2026-11-26T08:10:00", elapsed_time: 3000, icu_training_load: 60,
};

describe("real record shapes", () => {
  it("flags the HealthFit duplicate of a Zwift ride", () => {
    const r = findDuplicates([realHealthFitDup, realZwift]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ id: "i2", duplicate_of: "i1" });
    expect(r[0].reason).toContain("HealthFit");
  });
  it("flags the VirtualRide/trainer HealthFit copy of an outdoor Garmin ride and keeps the Garmin", () => {
    const r = findDuplicates([realGarmin, realGarminDup]);
    expect(r.map((d) => [d.id, d.duplicate_of])).toEqual([["i4", "i3"]]);
    expect(splitDuplicates([realGarminDup, realGarmin]).kept.map((a) => a.id)).toEqual(["i3"]);
  });
  it("does not flag a genuine indoor trainer ride (trainer true, watts, not HealthFit) overlapping an outdoor ride", () => {
    expect(findDuplicates([realGarmin, realIndoorTrainer])).toEqual([]);
    expect(isProbableDuplicate(realIndoorTrainer, realGarmin)).toBe(false);
    expect(isProbableDuplicate(realGarmin, realIndoorTrainer)).toBe(false);
  });
  it("detects HealthFit by oauth_client_name first, then source or device_name text; never by iPhone or OAUTH_CLIENT alone", () => {
    expect(isHealthFit(realHealthFitDup)).toBe(true);
    expect(isHealthFit({ oauth_client_name: "healthfit" })).toBe(true);
    expect(isHealthFit({ source: "HealthFit" })).toBe(true);
    expect(isHealthFit({ device_name: "HEALTHFIT sync" })).toBe(true);
    expect(isHealthFit({ source: "OAUTH_CLIENT", device_name: "iPhone15,2" })).toBe(false);
    expect(isHealthFit(realZwift)).toBe(false);
  });
  it("an HR-only record (stream_types) next to a power ride is flagged even if not HealthFit", () => {
    const hr = { ...realHealthFitDup, id: "i9", oauth_client_name: null };
    expect(findDuplicates([hr, realZwift]).map((d) => d.id)).toEqual(["i9"]);
  });
  it("uses the fallbacks when stream_types is absent", () => {
    const zNoStreams = { ...realZwift, stream_types: undefined, icu_average_watts: 220 };
    const hfFallback = { ...realHealthFitDup, stream_types: undefined, oauth_client_name: undefined, source: "HealthFit app" };
    expect(findDuplicates([zNoStreams, hfFallback]).map((d) => d.id)).toEqual(["i2"]);
  });
});

describe("findDuplicates", () => {
  it("flags the HealthFit copy of an indoor Zwift ride", () => {
    const r = findDuplicates([zwift, healthfitIndoor]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ id: "h1", duplicate_of: "z1" });
    expect(r[0].reason).toContain("HealthFit");
  });
  it("flags the HealthFit copy of an outdoor Garmin ride (matching is case-insensitive, order does not matter)", () => {
    const r = findDuplicates([{ ...healthfitOutdoor, oauth_client_name: "healthFIT" }, garmin]);
    expect(r.map((d) => [d.id, d.duplicate_of])).toEqual([["h2", "g1"]]);
  });
  it("flags a non-HealthFit HR-only copy of a power ride", () => {
    const hrOnly = { id: "w1", name: "Watch", source: "APPLE", start_date: zwift.start_date, elapsed_time: 3600, average_heartrate: 150 };
    expect(findDuplicates([zwift, hrOnly]).map((d) => d.id)).toEqual(["w1"]);
  });
  it("does not flag two genuine back-to-back rides", () => {
    const second = { ...garmin, id: "g2", start_date: "2026-11-29T10:00:00Z", start_date_local: "2026-11-29T10:00:00" };
    expect(findDuplicates([garmin, second])).toEqual([]);
    // Even if the second is HR-only, it does not overlap.
    const hrOnly = { id: "x", start_date: "2026-11-29T10:00:00Z", elapsed_time: 3000, average_heartrate: 130 };
    expect(findDuplicates([garmin, hrOnly])).toEqual([]);
  });
  it("does not flag an overlap of 50% or less", () => {
    // HealthFit 1h long, overlapping the Zwift ride by exactly 30 minutes = 50%: not flagged.
    const half = { ...healthfitIndoor, start_date: "2026-11-28T18:30:00Z", elapsed_time: 3600 };
    expect(findDuplicates([zwift, half])).toEqual([]);
    const forty = { ...healthfitIndoor, start_date: "2026-11-28T18:36:00Z", elapsed_time: 3600 };
    expect(findDuplicates([zwift, forty])).toEqual([]);
    const sixty = { ...healthfitIndoor, start_date: "2026-11-28T18:24:00Z", elapsed_time: 3600 };
    expect(findDuplicates([zwift, sixty]).map((d) => d.id)).toEqual(["h1"]);
  });
  it("does not flag HR-only when the other activity has no power or GPS, or when X has power", () => {
    const hrOnly = { id: "a", start_date: zwift.start_date, elapsed_time: 3600, average_heartrate: 150 };
    const other = { id: "b", start_date: zwift.start_date, elapsed_time: 3600, average_heartrate: 150 };
    expect(findDuplicates([hrOnly, other])).toEqual([]);
    expect(findDuplicates([zwift, { ...zwift, id: "z2" }])).toEqual([]);
  });
  it("never reads trainer or type: distance on a trainer-flagged record is not GPS, and is not needed", () => {
    // Fallback path (no stream_types): GPS only from start_latlng, so an HR-only record next to a GPS-less ride stays unflagged.
    const trainerRide = { id: "t", start_date: zwift.start_date, elapsed_time: 3600, distance: 20000, trainer: true, average_heartrate: 140 };
    const hrOnly = { id: "a", start_date: zwift.start_date, elapsed_time: 3600, average_heartrate: 150 };
    expect(findDuplicates([trainerRide, hrOnly])).toEqual([]);
    // Outdoor flag cannot be inferred from distance + trainer false any more; start_latlng is the fallback.
    const outdoorNoLatlng = { ...hrOnly, id: "o", distance: 20000, trainer: false };
    expect(findDuplicates([outdoorNoLatlng, hrOnly])).toEqual([]);
    const withLatlng = { ...hrOnly, id: "p", start_latlng: [51.5, -0.1] };
    expect(findDuplicates([withLatlng, hrOnly]).map((d) => d.id)).toEqual(["a"]);
  });
  it("handles no activities and one activity", () => {
    expect(findDuplicates([])).toEqual([]);
    expect(findDuplicates([healthfitIndoor])).toEqual([]);
  });
  it("ignores activities with a missing start or duration", () => {
    const noDuration = { ...healthfitIndoor, elapsed_time: undefined, moving_time: undefined };
    const noStart = { ...healthfitIndoor, start_date: undefined, start_date_local: undefined };
    expect(findDuplicates([zwift, noDuration, noStart])).toEqual([]);
    expect(isProbableDuplicate(noDuration, zwift)).toBe(false);
  });
  it("uses moving_time when elapsed_time is missing, and local time when UTC is missing", () => {
    const hf = { ...healthfitIndoor, elapsed_time: undefined, moving_time: 3400 };
    expect(findDuplicates([zwift, hf]).map((d) => d.id)).toEqual(["h1"]);
    const noUtc = (a: any) => ({ ...a, start_date: undefined });
    expect(findDuplicates([noUtc(zwift), noUtc(healthfitIndoor)]).map((d) => d.id)).toEqual(["h1"]);
  });
  it("with three overlapping activities flags only the copies, never both of a pair", () => {
    const r = findDuplicates([healthfitIndoor, { ...healthfitIndoor, id: "h3" }, zwift]);
    expect(r.map((d) => d.id).sort()).toEqual(["h1", "h3"]);
    expect(r.every((d) => d.duplicate_of === "z1")).toBe(true);
    // Chain: HR-only watch copy of a HealthFit copy of a power ride: original stays unflagged, nothing points at a flagged one.
    const watch = { id: "w", start_date: zwift.start_date, elapsed_time: 3600, average_heartrate: 150 };
    const chain = findDuplicates([zwift, healthfitIndoor, watch]);
    const flagged = new Set(chain.map((d) => d.id));
    expect(chain.some((d) => flagged.has(d.duplicate_of))).toBe(false);
    expect(flagged.has("z1")).toBe(false);
  });
  it("splitDuplicates keeps the originals", () => {
    const { kept, duplicates } = splitDuplicates([zwift, healthfitIndoor, garmin]);
    expect(kept.map((a) => a.id)).toEqual(["z1", "g1"]);
    expect(duplicates[0].activity.id).toBe("h1");
  });
});

// Fake fetch for the tool layer.
const fakeFetch = (acts: any[]) => async (url: string) => {
  let body: any = acts;
  if (url.includes("/wellness/")) body = { weight: 80 };
  else if (url.includes("/wellness?")) body = [{ ctl: 40, atl: 45, rampRate: 1 }];
  return new Response(JSON.stringify(body));
};
const all = [zwift, healthfitIndoor, garmin, healthfitOutdoor];

describe("tool layer", () => {
  it("get_snapshot hides duplicates, lists them and sums load for the last 7 days", async () => {
    const res: any = await snapshotTool(env, fakeFetch(all), NOW);
    const s = res.structuredContent;
    expect(s.recentActivities.map((a: any) => a.name)).toEqual(["Garmin Ride", "Zwift Race"]);
    expect(s.possible_duplicates).toEqual([ // newest first
      { id: "h2", name: "Outdoor Cycling", date: "2026-11-29", source: "OAUTH_CLIENT", load: 60, duplicate_of: "g1" },
      { id: "h1", name: "Indoor Cycling", date: "2026-11-28", source: "HealthFit", load: 22, duplicate_of: "z1" },
    ]);
    expect(s.duplicate_load_7d).toBe(82);
  });
  it("get_snapshot counts only duplicates from the last 7 days", async () => {
    const old = { ...healthfitIndoor, start_date: "2026-11-20T18:01:00Z", start_date_local: "2026-11-20T18:01:00" };
    const oldZ = { ...zwift, id: "z0", start_date: "2026-11-20T18:00:00Z", start_date_local: "2026-11-20T18:00:00" };
    const res: any = await snapshotTool(env, fakeFetch([oldZ, old]), NOW);
    expect(res.structuredContent.possible_duplicates).toHaveLength(1);
    expect(res.structuredContent.duplicate_load_7d).toBe(0);
  });
  it("get_snapshot with no duplicates keeps an empty list and 0", async () => {
    const res: any = await snapshotTool(env, fakeFetch([zwift]), NOW);
    expect(res.structuredContent.possible_duplicates).toEqual([]);
    expect(res.structuredContent.duplicate_load_7d).toBe(0);
  });
  it("the page's HTTP snapshot still includes every activity", async () => {
    const snap: any = await getSnapshot(env, NOW, fakeFetch(all) as any);
    expect(snap.recentActivities).toHaveLength(4);
  });
  it("list_activities excludes duplicates unless include_duplicates is true", async () => {
    const def: any = await listActivitiesTool(env, {}, fakeFetch(all), NOW);
    expect(def.structuredContent.count).toBe(2);
    expect(def.structuredContent.duplicates_excluded).toBe(2);
    expect(def.structuredContent.activities.map((a: any) => a.name)).toEqual(["Garmin Ride", "Zwift Race"]);
    const inc: any = await listActivitiesTool(env, { include_duplicates: true }, fakeFetch(all), NOW);
    expect(inc.structuredContent.count).toBe(4);
    expect(inc.structuredContent.duplicates_excluded).toBe(0);
  });
  it("the get_snapshot description states the CTL/ATL limitation", () => {
    expect(toolDescriptions.get_snapshot).toMatch(/CTL, ATL and form .* STILL INCLUDE duplicate load/);
    expect(toolDescriptions.get_snapshot).toContain("delete the duplicate in intervals.icu");
  });
});

// Reference: the original compare-every-pair rule, kept here only to check the faster sweep gives the same answer.
function naiveFindDuplicates(activities: any[]) {
  const order = activities.slice().sort(
    (a, b) => String(a.start_date ?? a.start_date_local ?? "").localeCompare(String(b.start_date ?? b.start_date_local ?? "")) ||
      String(a.id ?? "").localeCompare(String(b.id ?? "")),
  );
  const flagged = new Map<any, any>();
  const originals = new Set<any>();
  for (const x of order) {
    if (originals.has(x)) continue;
    let best: any;
    let bestShare = 0;
    for (const y of order) {
      if (flagged.has(y) || !isProbableDuplicate(x, y)) continue;
      const share = overlapShare(x, y);
      if (share > bestShare) { best = y; bestShare = share; }
    }
    if (!best) continue;
    flagged.set(x, best);
    originals.add(best);
  }
  return order.filter((a) => flagged.has(a)).map((a) => ({ id: a.id, duplicate_of: flagged.get(a).id }));
}

describe("sweep gives the same answer as comparing every pair", () => {
  it("matches the naive rule on ~400 activities (copies, clashes, missing times)", () => {
    let seed = 12345; // small deterministic random generator, so the test never flakes
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
    const list: any[] = [];
    const mk = (id: string, startMs: number, secs: number, extra: any) => {
      const iso = new Date(startMs).toISOString().slice(0, 19);
      list.push({ id, name: id, start_date: iso + "Z", start_date_local: iso, elapsed_time: secs, ...extra });
    };
    const base = Date.parse("2026-01-01T06:00:00Z");
    for (let i = 0; i < 260; i++) {
      const start = base + Math.floor(i / 2) * 3_600_000 * 7 + Math.floor(rnd() * 3_600_000); // clusters, some overlap
      const secs = 1800 + Math.floor(rnd() * 5400);
      mk(`o${i}`, start, secs, { source: "GARMIN_CONNECT", stream_types: ["time", "watts", "latlng", "heartrate"] });
      if (rnd() < 0.6) { // a copy shortly after, sometimes HealthFit, sometimes HR-only
        const kind = rnd();
        mk(`c${i}`, start + Math.floor(rnd() * 600_000), secs - 100, kind < 0.5
          ? { oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"] }
          : kind < 0.8 ? { stream_types: ["time", "heartrate"] } : { stream_types: ["time", "watts"] });
      }
    }
    // Records with no UTC start (local only) and with no duration must be handled the same way too.
    list.push({ id: "l1", start_date_local: "2026-01-01T06:05:00", elapsed_time: 3000, oauth_client_name: "HealthFit", stream_types: ["time", "heartrate"] });
    list.push({ id: "n1", start_date: "2026-01-01T06:00:00Z", start_date_local: "2026-01-01T06:00:00", oauth_client_name: "HealthFit" });
    expect(list.length).toBeGreaterThan(400);
    const fast = findDuplicates(list);
    const slow = naiveFindDuplicates(list);
    expect(slow.length).toBeGreaterThan(50); // the fixture really contains duplicates
    expect(fast.map(({ id, duplicate_of }) => ({ id, duplicate_of })).sort((a: any, b: any) => String(a.id).localeCompare(String(b.id))))
      .toEqual(slow.sort((a, b) => String(a.id).localeCompare(String(b.id))));
  });
});
