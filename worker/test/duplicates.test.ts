// Duplicate detection: pure rule tests plus the tool layer (fake data, no network).
import { describe, expect, it } from "vitest";
import { findDuplicates, isProbableDuplicate, splitDuplicates } from "../src/duplicates";
import { listActivitiesTool, snapshotTool, toolDescriptions } from "../src/tools";
import { getSnapshot } from "../src/snapshot";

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
  it("treats a trainer ride's distance as no GPS", () => {
    const trainerRide = { id: "t", start_date: zwift.start_date, elapsed_time: 3600, distance: 20000, trainer: true, average_heartrate: 140 };
    const hrOnly = { id: "a", start_date: zwift.start_date, elapsed_time: 3600, average_heartrate: 150 };
    expect(findDuplicates([trainerRide, hrOnly])).toEqual([]);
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
