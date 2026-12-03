// Athlete settings for get_snapshot (issue #21).
// No extra API call and no KV: every intervals.icu activity record carries the settings that were in force
// for it, so we read them from the LATEST non-duplicate activity of each sport in the snapshot's own
// 14-day fetch. A sport with no activity in that window is listed in `missing_sports` (settings come from
// recent activities, so they can lag a change made today until the next activity of that sport).
//
// The PRIMARY source is the athlete's real sport settings,
// GET /api/v1/athlete/{id}/sport-settings (one extra read, no KV).
// That is what intervals.icu itself uses, so it shows today's FTP / indoor FTP / LTHR even before the next ride.
// The activity-derived settings above are kept as the FALLBACK (and still supply resting HR, weight and
// source_activity). If the sport-settings call fails or returns nothing usable, get_snapshot still works from
// the activities alone and says so with `sport_settings_unavailable: true` and `source: "activities (fallback)"`.
import { sortNewestFirst } from "./snapshot";
import { splitDuplicates } from "./duplicates";
import { intervalsGet, type FetchFn, type IntervalsEnv } from "./intervals";
import { toLocalTimestamp } from "./time";
import { finiteOrUndefined, round1 } from "./util";

// Sport types we report. Others (e.g. WeightTraining) are ignored.
export const SETTINGS_SPORTS = ["VirtualRide", "Ride", "Run"] as const;

// ---------------------------------------------------------------------------------------------
// FIELDS USED. CONFIRMED = seen in real activity records (coach, 30 Nov 2026).
// ASSUMPTIONS (marked below) are how we READ those values, not their names.
// ---------------------------------------------------------------------------------------------
export const SETTINGS_FIELDS = {
  ftp: "icu_ftp", // CONFIRMED, watts
  lthr: "lthr", // CONFIRMED, bpm
  maxHr: "athlete_max_hr", // CONFIRMED, bpm
  restingHr: "icu_resting_hr", // CONFIRMED, bpm
  weight: "icu_weight", // CONFIRMED, kg
  // CONFIRMED name and shape (real data, 1 Dec 2026), bpm: each number is the UPPER bound of its zone, e.g.
  // [129,143,150,160,164,169,178] (zone 1 starts at 0, zone N starts where zone N-1 ends).
  hrZones: "icu_hr_zones",
  // CONFIRMED name, % of FTP: same upper-bound reading; the last value is 999, which means "no limit" (confirmed 1 Dec 2026).
  powerZones: "icu_power_zones",
} as const;

// The activity fields settingsFromActivities reads (its own, plus `id`, `type` and `start_date_local` for source_activity and sorting).
export const SETTINGS_ACTIVITY_FIELDS: readonly string[] = [...Object.values(SETTINGS_FIELDS), "id", "type", "start_date_local", "start_date"];

// ---------------------------------------------------------------------------------------------
// SPORT-SETTINGS FIELDS. Names are from the SportSettings schema in docs/intervals-openapi.json.
// "SCHEMA" = named in the OpenAPI spec (CONFIRMED names); NOT yet seen in a live response, so the units and readings marked ASSUMPTION are kept.
// ---------------------------------------------------------------------------------------------
export const SPORT_SETTINGS_FIELDS = {
  types: "types", // SCHEMA, array of sport names this entry covers, e.g. ["Ride","VirtualRide"]. Used to match a sport.
  ftp: "ftp", // SCHEMA, watts. The OUTDOOR / default FTP.
  indoorFtp: "indoor_ftp", // SCHEMA, watts. Indoor (Zwift / VirtualRide) FTP; may be absent or 0 when not set.
  wPrime: "w_prime", // SCHEMA, joules
  pMax: "p_max", // SCHEMA, watts
  lthr: "lthr", // SCHEMA, bpm
  maxHr: "max_hr", // SCHEMA, bpm
  // Same reading as the activity fields (CONFIRMED live 1 Dec 2026 for icu_power_zones / icu_hr_zones; CONFIRMED live 3 Dec 2026 that
  // sport-settings power zones end open-ended, consistent with upper bounds and a 999 cap): power zones are % of FTP upper bounds (last one 999 = no limit);
  // hr zones are bpm upper bounds. The OpenAPI spec only says "array of integers".
  powerZones: "power_zones",
  powerZoneNames: "power_zone_names", // SCHEMA, array of text
  hrZones: "hr_zones",
  hrZoneNames: "hr_zone_names", // SCHEMA, array of text
  sweetSpotMin: "sweet_spot_min", // SCHEMA, CONFIRMED live 3 Dec 2026: % of FTP (84)
  sweetSpotMax: "sweet_spot_max", // SCHEMA, CONFIRMED live 3 Dec 2026: % of FTP (97)
  thresholdPace: "threshold_pace", // SCHEMA, number. KEPT ASSUMPTION (cannot be checked: no Run threshold_pace is set): metres per second (the spec gives no unit; `pace_units` names the display unit)
  paceUnits: "pace_units", // SCHEMA, text
  updated: "updated", // SCHEMA, timestamp of the last edit (shown in local time)
} as const;

// Numbers at or above this in the last power zone mean "open ended" (intervals.icu uses 999).
const OPEN_ENDED = 900;


// Upper bounds [129, 146, 160] -> [{zone:1, from:0, to:129}, {zone:2, from:129, to:146}, ...].
// Returns undefined unless it is a non-empty list of numbers.
function toZones(bounds: unknown) {
  if (!Array.isArray(bounds) || bounds.length === 0 || !bounds.every((b) => finiteOrUndefined(b) !== undefined)) return undefined;
  let from = 0;
  return (bounds as number[]).map((to, i) => {
    const zone = { zone: i + 1, from, to: to >= OPEN_ENDED ? undefined : to };
    from = to;
    return zone;
  });
}

// Power zones: % of FTP, plus watts when the activity's FTP is known.
function toPowerZones(bounds: unknown, ftp: number | undefined) {
  const zones = toZones(bounds);
  if (!zones) return undefined;
  const watts = (pct: number) => (ftp ? Math.round((pct / 100) * ftp) : undefined);
  return zones.map((z) => ({
    zone: z.zone,
    from_pct: z.from,
    to_pct: z.to,
    from_watts: watts(z.from),
    to_watts: z.to === undefined ? undefined : watts(z.to),
  }));
}

// Settings of one activity (fields that are missing are simply left undefined).
function settingsOf(a: any) {
  const f = SETTINGS_FIELDS;
  const ftp = finiteOrUndefined(a[f.ftp]);
  return {
    ftp,
    lthr: finiteOrUndefined(a[f.lthr]),
    max_hr: finiteOrUndefined(a[f.maxHr]),
    resting_hr: finiteOrUndefined(a[f.restingHr]),
    weight: finiteOrUndefined(a[f.weight]),
    hr_zones: toZones(a[f.hrZones]),
    power_zones: toPowerZones(a[f.powerZones], ftp),
    source_activity: { id: a.id, date: a.start_date_local?.split("T")[0] },
  };
}

// Settings per sport from the latest non-duplicate activity of each, plus the most recent weight.
export function settingsFromActivities(activities: any[]) {
  const kept = sortNewestFirst(splitDuplicates(activities).kept); // newest first
  const bySport: Record<string, ReturnType<typeof settingsOf>> = {};
  const missing_sports: string[] = [];
  let weight: number | undefined;
  for (const sport of SETTINGS_SPORTS) {
    const latest = kept.find((a) => a.type === sport);
    if (!latest) {
      missing_sports.push(sport);
      continue;
    }
    bySport[sport] = settingsOf(latest);
  }
  // Top-level weight: icu_weight of the most recent of those source activities that has one.
  const sources = SETTINGS_SPORTS.filter((s) => bySport[s]).map((s) => kept.find((a) => a.type === s)!);
  for (const a of sortNewestFirst(sources)) {
    weight = finiteOrUndefined(a[SETTINGS_FIELDS.weight]);
    if (weight !== undefined) break;
  }
  return { weight: weight === undefined ? undefined : round1(weight), sports: bySport, missing_sports };
}

// ---------------------------------------------------------------------------------------------
// SPORT-SETTINGS (issue #45)
// ---------------------------------------------------------------------------------------------
const strList = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;

// Read the athlete's sport-settings list (one entry per group of sports). Returns the list, or undefined if the
// call failed or gave nothing usable. NEVER throws: the snapshot must not break because of this call.
export async function getSportSettings(
  env: IntervalsEnv,
  fetchFn?: FetchFn,
): Promise<any[] | undefined> {
  try {
    const data = await intervalsGet(env, "sport-settings", fetchFn);
    // Keep only real entries: objects with a `types` list.
    const list = Array.isArray(data) ? data.filter((e) => strList(e?.[SPORT_SETTINGS_FIELDS.types])) : [];
    if (list.length === 0) return undefined; // nothing usable
    return list;
  } catch {
    return undefined; // 401 / 500 / network error / bad JSON: fall back to the activities
  }
}

// What one sport-settings entry says, in the output shape. `ftp` is the OUTDOOR FTP and `indoor_ftp` the indoor
// (Zwift / VirtualRide) one. Power zones are % of FTP, with watts worked out from `ftp`; when an indoor FTP
// is set we also give the watts from `indoor_ftp` (from_watts_indoor / to_watts_indoor).
function fromEntry(e: any, timeZone?: string) {
  const f = SPORT_SETTINGS_FIELDS;
  const ftp = finiteOrUndefined(e[f.ftp]);
  const indoorRaw = finiteOrUndefined(e[f.indoorFtp]);
  const indoor_ftp = indoorRaw && indoorRaw > 0 ? indoorRaw : undefined; // 0 / missing = not set
  const zones = toPowerZones(e[f.powerZones], ftp);
  const indoorZones = indoor_ftp ? toPowerZones(e[f.powerZones], indoor_ftp) : undefined;
  const power_zones = zones?.map((z, i) => ({
    ...z,
    from_watts_indoor: indoorZones?.[i].from_watts,
    to_watts_indoor: indoorZones?.[i].to_watts,
  }));
  const updated = toLocalTimestamp(e[f.updated], timeZone);
  return {
    types: strList(e[f.types]),
    ftp,
    indoor_ftp,
    w_prime: finiteOrUndefined(e[f.wPrime]),
    p_max: finiteOrUndefined(e[f.pMax]),
    lthr: finiteOrUndefined(e[f.lthr]),
    max_hr: finiteOrUndefined(e[f.maxHr]),
    hr_zones: toZones(e[f.hrZones]),
    hr_zone_names: strList(e[f.hrZoneNames]),
    power_zones,
    power_zone_names: strList(e[f.powerZoneNames]),
    sweet_spot_min: finiteOrUndefined(e[f.sweetSpotMin]),
    sweet_spot_max: finiteOrUndefined(e[f.sweetSpotMax]),
    threshold_pace: finiteOrUndefined(e[f.thresholdPace]),
    pace_units: typeof e[f.paceUnits] === "string" ? (e[f.paceUnits] as string) : undefined,
    updated: typeof updated === "string" ? updated : undefined,
  };
}

// Settings for get_snapshot: sport-settings first, activities as fallback.
//  - A sport found in sport-settings (matched through its `types` list) takes ftp / lthr / max_hr / zones and
//    the new fields from there; resting_hr, weight and source_activity still come from the latest activity.
//  - A sport sport-settings does not cover keeps its activity-derived values.
//  - `source` says which path was used. If sport-settings failed or matched none of our sports,
//    the output is exactly today's activity-derived settings plus `sport_settings_unavailable: true`.
export function buildSettings(activities: any[], sportSettings: any[] | undefined, timeZone?: string) {
  const fromActs = settingsFromActivities(activities);
  const entryFor = (sport: string) =>
    sportSettings?.find((e) => strList(e?.[SPORT_SETTINGS_FIELDS.types])?.includes(sport));
  const covered = SETTINGS_SPORTS.filter((s) => entryFor(s));
  if (covered.length === 0) {
    return { ...fromActs, source: "activities (fallback)" as const, sport_settings_unavailable: true };
  }
  const sports: Record<string, any> = { ...fromActs.sports };
  for (const sport of covered) {
    // Only defined values override, so a field missing from sport-settings keeps the activity value.
    const fresh = fromEntry(entryFor(sport), timeZone);
    const merged: Record<string, any> = { ...(sports[sport] ?? {}) };
    for (const [k, v] of Object.entries(fresh)) if (v !== undefined) merged[k] = v;
    sports[sport] = merged;
  }
  return {
    weight: fromActs.weight,
    sports,
    // Sports with neither a sport-settings entry nor a recent activity.
    missing_sports: SETTINGS_SPORTS.filter((s) => !sports[s]) as string[],
    source: "sport-settings" as const,
  };
}
