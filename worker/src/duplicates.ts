// Duplicate detection (spec: "Duplicate detection", issue #19).
// HealthFit (via the Apple Watch) records a second copy of many Zwift and Garmin rides, and that copy
// adds its own training load. This file is the ONE place with the rule. Later features (weekly totals,
// session counts) must call splitDuplicates / findDuplicates instead of re-writing it.
// Nothing is ever deleted: callers hide the copy and report it.

// ---------------------------------------------------------------------------------------------
// ASSUMPTIONS: every intervals.icu field name used for this rule is listed here and nowhere else.
// We can't reach intervals.icu from the sandbox, so check these against real records.
// ---------------------------------------------------------------------------------------------
export const ASSUMPTIONS = {
  // Where the recording app shows up. ASSUMPTION: `source` (e.g. "STRAVA", "OAUTH_CLIENT"),
  // `oauth_client_name` (the app that uploaded it, e.g. "HealthFit") and `device_name`.
  // The first one present is shown as the "source" in possible_duplicates.
  source: ["source", "oauth_client_name", "device_name"],
  // ASSUMPTION: a case-insensitive match on this text in any source field means HealthFit.
  healthfitText: "healthfit",
  // Power present. ASSUMPTION: a number above 0 (or `true`) in any of these.
  power: ["icu_average_watts", "average_watts", "device_watts"],
  // Heart rate present. ASSUMPTION: a number above 0 in any of these.
  heartRate: ["average_heartrate", "max_heartrate"],
  // GPS present. ASSUMPTION: `has_gps` true, OR a non-empty `start_latlng`,
  // OR `distance` above 0 while `trainer` is false (a trainer ride has distance but no GPS).
  gps: { flag: "has_gps", latlng: "start_latlng", distance: "distance", trainer: "trainer" },
  // Time range. ASSUMPTION: `start_date` is UTC, `start_date_local` is local; length = elapsed_time, else moving_time.
  startUtc: "start_date",
  startLocal: "start_date_local",
  duration: ["elapsed_time", "moving_time"],
  // Load of one activity (for possible_duplicates). ASSUMPTION: first of these that is a number.
  load: ["icu_training_load", "hr_load"],
} as const;

// More than this share of X's duration must overlap Y.
export const OVERLAP_THRESHOLD = 0.5;

export interface DuplicateFlag {
  id: unknown; // the flagged activity's id
  duplicate_of: unknown; // id of the activity it copies
  reason: string;
}

const positive = (v: unknown) => (typeof v === "number" && v > 0) || v === true;

export function sourceOf(a: any): string | undefined {
  for (const f of ASSUMPTIONS.source) if (typeof a?.[f] === "string" && a[f] !== "") return a[f];
  return undefined;
}

export const isHealthFit = (a: any): boolean =>
  ASSUMPTIONS.source.some((f) => typeof a?.[f] === "string" && a[f].toLowerCase().includes(ASSUMPTIONS.healthfitText));

const hasPower = (a: any): boolean => ASSUMPTIONS.power.some((f) => positive(a?.[f]));
const hasHR = (a: any): boolean => ASSUMPTIONS.heartRate.some((f) => positive(a?.[f]));
function hasGps(a: any): boolean {
  const g = ASSUMPTIONS.gps;
  if (a?.[g.flag] === true) return true;
  if (Array.isArray(a?.[g.latlng]) && a[g.latlng].length > 0) return true;
  return positive(a?.[g.distance]) && a?.[g.trainer] === false;
}

// First number among the load fields, or undefined.
export function loadOf(a: any): number | undefined {
  for (const f of ASSUMPTIONS.load) if (typeof a?.[f] === "number") return a[f];
  return undefined;
}

// Start time in ms. Both activities of a pair must use the same field, otherwise UTC and local clocks mix.
const startMs = (a: any, local: boolean): number => {
  const text = a?.[local ? ASSUMPTIONS.startLocal : ASSUMPTIONS.startUtc];
  if (typeof text !== "string") return NaN;
  // A text with no zone is read as UTC; that is fine as long as both sides are read the same way.
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) || !text.includes("T") ? text : text + "Z");
};
const durationMs = (a: any): number => {
  for (const f of ASSUMPTIONS.duration) if (typeof a?.[f] === "number" && a[f] > 0) return a[f] * 1000;
  return NaN;
};

// How much of X's duration is covered by Y (0 to 1). 0 if a start time or duration is missing.
export function overlapShare(x: any, y: any): number {
  const dx = durationMs(x);
  const dy = durationMs(y);
  if (Number.isNaN(dx) || Number.isNaN(dy)) return 0;
  // Prefer UTC for both; fall back to local for both if either lacks it.
  const local = Number.isNaN(startMs(x, false)) || Number.isNaN(startMs(y, false));
  const sx = startMs(x, local);
  const sy = startMs(y, local);
  if (Number.isNaN(sx) || Number.isNaN(sy)) return 0;
  const overlap = Math.min(sx + dx, sy + dy) - Math.max(sx, sy);
  return overlap > 0 ? overlap / dx : 0;
}

// Could X be a duplicate of Y? (The rule for one ordered pair.) Never true for a HealthFit Y: a HealthFit
// copy is never the original.
export function isProbableDuplicate(x: any, y: any): boolean {
  if (x === y || isHealthFit(y)) return false;
  if (overlapShare(x, y) <= OVERLAP_THRESHOLD) return false;
  if (isHealthFit(x)) return true;
  return hasHR(x) && !hasPower(x) && !hasGps(x) && (hasPower(y) || hasGps(y));
}

// Splits activities into the ones to keep and the flagged copies (with the activity each copies).
// A pair is never flagged both ways: an original is never flagged, and a flagged copy is never an original.
export function splitDuplicates(activities: any[]) {
  const list = activities.filter((a) => a && typeof a === "object");
  // Fixed order (by start time, then id) so the answer doesn't depend on the order intervals.icu lists them.
  const order = list.slice().sort(
    (a, b) => String(a.start_date ?? a.start_date_local ?? "").localeCompare(String(b.start_date ?? b.start_date_local ?? "")) ||
      String(a.id ?? "").localeCompare(String(b.id ?? "")),
  );
  const flagged = new Map<any, { original: any; reason: string }>();
  const originals = new Set<any>();
  for (const x of order) {
    if (originals.has(x)) continue;
    // Best original = the candidate that overlaps X most.
    let best: any;
    let bestShare = 0;
    for (const y of order) {
      if (flagged.has(y) || !isProbableDuplicate(x, y)) continue;
      const share = overlapShare(x, y);
      if (share > bestShare) { best = y; bestShare = share; }
    }
    if (!best) continue;
    flagged.set(x, {
      original: best,
      reason: `${isHealthFit(x) ? "HealthFit copy" : "HR-only (no power or GPS)"}; overlaps "${best.name ?? best.id}" by ${Math.round(bestShare * 100)}%`,
    });
    originals.add(best);
  }
  const kept = list.filter((a) => !flagged.has(a));
  const duplicates = list.filter((a) => flagged.has(a)).map((a) => ({ activity: a, ...flagged.get(a)! }));
  return { kept, duplicates };
}

// Plain list form: [{ id, duplicate_of, reason }].
export function findDuplicates(activities: any[]): DuplicateFlag[] {
  return splitDuplicates(activities).duplicates.map((d) => ({
    id: d.activity.id,
    duplicate_of: d.original.id,
    reason: d.reason,
  }));
}
