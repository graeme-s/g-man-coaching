// Athlete settings for get_snapshot (issue #21).
// No extra API call and no KV: every intervals.icu activity record carries the settings that were in force
// for it, so we read them from the LATEST non-duplicate activity of each sport in the snapshot's own
// 14-day fetch. A sport with no activity in that window is listed in `missing_sports` (settings come from
// recent activities, so they can lag a change made today until the next activity of that sport).
// Decision: no fallback call to /athlete/{id}. The sport-settings field names there are not confirmed,
// and a cached extra call adds CPU/complexity for little gain; the 14-day window covers regular sports.
import { sortNewestFirst } from "./snapshot";
import { splitDuplicates } from "./duplicates";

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

// Numbers at or above this in the last power zone mean "open ended" (intervals.icu uses 999).
const OPEN_ENDED = 900;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const round1 = (n: number) => Math.round(n * 10) / 10;

// Upper bounds [129, 146, 160] -> [{zone:1, from:0, to:129}, {zone:2, from:129, to:146}, ...].
// Returns undefined unless it is a non-empty list of numbers.
function toZones(bounds: unknown) {
  if (!Array.isArray(bounds) || bounds.length === 0 || !bounds.every((b) => num(b) !== undefined)) return undefined;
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
  const ftp = num(a[f.ftp]);
  return {
    ftp,
    lthr: num(a[f.lthr]),
    max_hr: num(a[f.maxHr]),
    resting_hr: num(a[f.restingHr]),
    weight: num(a[f.weight]),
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
    weight = num(a[SETTINGS_FIELDS.weight]);
    if (weight !== undefined) break;
  }
  return { weight: weight === undefined ? undefined : round1(weight), sports: bySport, missing_sports };
}
