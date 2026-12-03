// Duplicate detection (spec: "Duplicate detection", issue #19).
// HealthFit (via the Apple Watch) records a second copy of many Zwift and Garmin rides, and that copy
// adds its own training load. This file is the ONE place with the rule. Later features (weekly totals,
// session counts) must call splitDuplicates / findDuplicates instead of re-writing it.
// Nothing is ever deleted: callers hide the copy and report it.

// ---------------------------------------------------------------------------------------------
// FIELDS USED. Every intervals.icu field name used for this rule is listed here and nowhere else.
// CONFIRMED = checked against real intervals.icu activity records (30 Nov 2026).
// FALLBACK = not seen in real records; only used when the confirmed field is absent.
// Facts from the real records: Zwift rides have source "ZWIFT"; HealthFit duplicates have
// source "OAUTH_CLIENT", oauth_client_name "HealthFit", device_name "iPhone...". A Zwift ride's stream_types
// include "watts" and "latlng"; a HealthFit duplicate has only ["time","heartrate"]; device_watts is true on
// Zwift rides and null on duplicates. `type` and `trainer` are NOT reliable (a HealthFit copy of an outdoor
// Garmin ride came through as "VirtualRide", trainer true), so this rule never reads them.
// ---------------------------------------------------------------------------------------------
export const ASSUMPTIONS = {
  // HealthFit. CONFIRMED: `oauth_client_name` matches /healthfit/i (primary).
  // FALLBACK: `source` or `device_name` contains "healthfit".
  healthfit: { primary: "oauth_client_name", fallback: ["source", "device_name"], pattern: /healthfit/i },
  // Shown as "source" in possible_duplicates: first one present. CONFIRMED: `source` ("ZWIFT", "OAUTH_CLIENT");
  // `oauth_client_name` and `device_name` are CONFIRMED too, used when `source` is empty.
  source: ["source", "oauth_client_name", "device_name"],
  // Which streams the recording has. CONFIRMED: `stream_types` (array of strings).
  streams: { field: "stream_types", watts: "watts", latlng: "latlng", heartrate: "heartrate" },
  // Power present. CONFIRMED: "watts" in stream_types, or `device_watts` === true.
  // FALLBACK (only when stream_types is absent): a number above 0 in `icu_average_watts` / `average_watts`.
  power: { deviceWatts: "device_watts", averages: ["icu_average_watts", "average_watts"] },
  // GPS present. CONFIRMED: "latlng" in stream_types.
  // FALLBACK (only when stream_types is absent): a non-empty `start_latlng`.
  gps: { startLatlng: "start_latlng" },
  // Heart rate present. CONFIRMED: "heartrate" in stream_types.
  // FALLBACK (only when stream_types is absent): a number above 0 in `average_heartrate` / `max_heartrate`.
  heartRate: ["average_heartrate", "max_heartrate"],
  // Time range. Names CONFIRMED by the spec (Activity: start_date, start_date_local, elapsed_time, moving_time; seconds, int32).
  // KEPT as an assumption: that `start_date` is UTC (the spec types it as plain text and does not say). Length = elapsed_time, else moving_time.
  startUtc: "start_date",
  startLocal: "start_date_local",
  duration: ["elapsed_time", "moving_time"],
  // Load of one activity (for possible_duplicates). Names CONFIRMED by the spec (Activity: icu_training_load, hr_load; integers).
  // The order is our choice: the first of these that is a number.
  load: ["icu_training_load", "hr_load"],
} as const;

// More than this share of X's duration must overlap Y.
export const OVERLAP_THRESHOLD = 0.5;

// Every activity field the rules above read (plus `id` and `name`, used to pair and describe flagged copies).
// Built from ASSUMPTIONS, so it cannot drift from them. Callers that ask intervals.icu for a field list add this.
export const DUPLICATE_FIELDS: readonly string[] = [...new Set([
  "id", "name",
  ASSUMPTIONS.healthfit.primary, ...ASSUMPTIONS.healthfit.fallback,
  ...ASSUMPTIONS.source,
  ASSUMPTIONS.streams.field,
  ASSUMPTIONS.power.deviceWatts, ...ASSUMPTIONS.power.averages,
  ASSUMPTIONS.gps.startLatlng,
  ...ASSUMPTIONS.heartRate,
  ASSUMPTIONS.startUtc, ASSUMPTIONS.startLocal, ...ASSUMPTIONS.duration,
  ...ASSUMPTIONS.load,
])];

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

// Can feedback (RPE, feel, tags) be written to this activity through the API? NO for Strava-imported activities:
// the OpenAPI spec says of updateActivity "Strava activities cannot be updated". Strava is recognised by the activity's
// `source` field, the same field sourceOf() reads first (enum value "STRAVA" in the spec; compared ignoring case).
// KEPT UNCONFIRMED: that real Strava imports carry source "STRAVA". The spec lists STRAVA in the source enum, and live data (3 Dec 2026)
// showed ZWIFT, GARMIN_CONNECT and OAUTH_CLIENT, but no Strava-sourced activity has been seen. A record with no
// `source` at all counts as editable; the write tool still refuses cleanly if intervals.icu says no.
export function isStravaSource(a: any): boolean {
  return typeof a?.source === "string" && a.source.trim().toLowerCase() === "strava";
}
export const canEditFeedback = (a: any): boolean => !isStravaSource(a);

const text = (v: unknown): v is string => typeof v === "string" && v !== "";

export function isHealthFit(a: any): boolean {
  const h = ASSUMPTIONS.healthfit;
  if (text(a?.[h.primary]) && h.pattern.test(a[h.primary])) return true;
  return h.fallback.some((f) => text(a?.[f]) && h.pattern.test(a[f]));
}

// stream_types as a list, or undefined when the record does not carry it.
const streamsOf = (a: any): string[] | undefined => {
  const s = a?.[ASSUMPTIONS.streams.field];
  return Array.isArray(s) ? s : undefined;
};

export function hasPower(a: any): boolean {
  const streams = streamsOf(a);
  if (streams?.includes(ASSUMPTIONS.streams.watts) || a?.[ASSUMPTIONS.power.deviceWatts] === true) return true;
  return !streams && ASSUMPTIONS.power.averages.some((f) => positive(a?.[f]));
}
function hasGps(a: any): boolean {
  const streams = streamsOf(a);
  if (streams) return streams.includes(ASSUMPTIONS.streams.latlng);
  const ll = a?.[ASSUMPTIONS.gps.startLatlng];
  return Array.isArray(ll) && ll.length > 0;
}
// Heart rate and nothing else: with stream_types, "heartrate" and neither watts nor latlng;
// without it, the old rule (an HR average, no power, no GPS).
function isHrOnly(a: any): boolean {
  const streams = streamsOf(a);
  if (streams) return streams.includes(ASSUMPTIONS.streams.heartrate) && !hasPower(a) && !hasGps(a);
  return ASSUMPTIONS.heartRate.some((f) => positive(a?.[f])) && !hasPower(a) && !hasGps(a);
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
  return isHrOnly(x) && (hasPower(y) || hasGps(y));
}

// For each activity (by position in `order`), the positions of the activities whose time range overlaps it,
// ascending. A sweep: sort by start, and compare each activity only with the later starts that begin before
// it ends. That is about n log n for normal data instead of comparing every pair. overlapShare() still makes
// the final call, so this only has to be a superset of the true overlaps.
// overlapShare reads UTC start times, or local ones when either activity of a pair lacks UTC, so two sweeps:
// one on UTC (all pairs), one on local (only pairs where someone lacks UTC).
function overlapCandidates(order: any[]): number[][] {
  const out: Set<number>[] = order.map(() => new Set<number>());
  const sweep = (local: boolean, keepPair: (i: number, j: number) => boolean) => {
    const items: { i: number; start: number; end: number }[] = [];
    order.forEach((a, i) => {
      const start = startMs(a, local);
      const dur = durationMs(a);
      if (!Number.isNaN(start) && !Number.isNaN(dur)) items.push({ i, start, end: start + dur });
    });
    items.sort((a, b) => a.start - b.start);
    for (let k = 0; k < items.length; k++) {
      for (let m = k + 1; m < items.length && items[m].start < items[k].end; m++) {
        if (!keepPair(items[k].i, items[m].i)) continue;
        out[items[k].i].add(items[m].i);
        out[items[m].i].add(items[k].i);
      }
    }
  };
  const hasUtc = order.map((a) => !Number.isNaN(startMs(a, false)));
  sweep(false, () => true);
  sweep(true, (i, j) => !hasUtc[i] || !hasUtc[j]);
  return out.map((s) => [...s].sort((a, b) => a - b));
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
  const candidates = overlapCandidates(order);
  for (let xi = 0; xi < order.length; xi++) {
    const x = order[xi];
    if (originals.has(x)) continue;
    // Best original = the candidate that overlaps X most (ties: the earliest in `order`).
    let best: any;
    let bestShare = 0;
    for (const yi of candidates[xi]) {
      const y = order[yi];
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
