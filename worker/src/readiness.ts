// Readiness: should a test or hard session go ahead today? (spec "Readiness", issue #20)
// Computed on the fly from ONE 60-day wellness fetch. Nothing is stored.
// The maths is in the pure function computeReadiness() (easy to test); readinessFromRecords() applies it to wellness records the caller already fetched.
import { type IntervalsEnv, shiftDate, todayFor, timezoneOf } from "./intervals";
import { FORM_EDGES, type FormBand, type FormMode, type FormZone, formBands, formPercent, formZone, parseFormMode } from "./form";
import { FIELDS, computeForm, firstNumber } from "./trends";
import { isoWithOffset } from "./time";
import { mean, round1, round2 } from "./util";

export const BASELINE_DAYS = 60;
export const MIN_BASELINE_DAYS = 14; // fewer days of data than this: no baseline (null + a reason)
export const RHR_UP_BPM = 5; // rhr_up: at least this far above the 60-day mean...
export const RHR_UP_DAYS = 2; // ...on this many days in a row (today and yesterday)
export const SHORT_SLEEP_SECS = 6 * 3600; // short_sleep: strictly under 6 h
// form_high_risk: form zone is high_risk (percent mode: form% < -30; absolute mode: CTL - ATL < -30). See form.ts.

// ASSUMPTIONS TABLE (what we believe about intervals.icu wellness records, and how sure we are)
//
// | Assumption                                   | Status                      | Evidence                                  |
// |----------------------------------------------|-----------------------------|-------------------------------------------|
// | Sleep, HRV and resting HR are stored on the  | CONFIRMED (1 Dec 2026)      | The watch was NOT worn on the night of    |
// | date you WAKE UP, so "last night" is on      |                             | Mon 30 Nov -> Tue 1 Dec, and the 1 Dec    |
// | TODAY's record.                              |                             | record has no sleep. The latest sleep is  |
// |                                              |                             | dated 30 Nov (6.1 h): that is the night   |
// |                                              |                             | of Sun 29 -> Mon 30 Nov. (Had sleep been  |
// |                                              |                             | stored on the bedtime date, 1 Dec would   |
// |                                              |                             | have held the 30 Nov night.)              |
// | Overnight values usually arrive by about     | OBSERVED (1 Dec 2026)       | 1 Dec HRV and resting HR synced at 06:57. |
// | 10am local time.                             | (a rule of thumb, not a     | Sleep can arrive later, hence the cut-off |
// |                                              | guarantee)                  | OVERNIGHT_PENDING_UNTIL below.            |
//
// Consequences: if today's record has no value, the flag that needs it is UNKNOWN. Yesterday's record is the night
// before last, so it is never used as "last night". The most recent older reading (within 14 days) is reported as
// `last_known`, for context only: it never feeds a flag.
// Field names are the shared FIELDS table in trends.ts (hrv via HRV_FIELDS, restingHR, sleepSecs, ctl, atl).
//
// PENDING vs NOT RECORDED: a missing overnight value before this local time (Europe/London unless TIMEZONE says
// otherwise) is "pending" (the watch may simply not have synced yet); from this time it is "not_recorded".
// Change the cut-off here only.
export const OVERNIGHT_PENDING_UNTIL = "10:00";

// True while overnight values may still be on their way: local time of day (HH:MM) is before OVERNIGHT_PENDING_UNTIL.
export function overnightPending(now: Date, timeZone?: string): boolean {
  return isoWithOffset(now, timeZone).slice(11, 16) < OVERNIGHT_PENDING_UNTIL; // "07:05" < "10:00"
}
// The cut-off as people say it: "10:00" -> "10am", "13:30" -> "1:30pm".
export function cutoffText(): string {
  const [h, m] = OVERNIGHT_PENDING_UNTIL.split(":").map(Number);
  return `${h % 12 || 12}${m ? ":" + String(m).padStart(2, "0") : ""}${h < 12 ? "am" : "pm"}`;
}
const LAST_KNOWN_DAYS = 14;

export interface Baseline {
  days: number | null; // how many days of data the baseline used (60-day window)
  mean: number | null;
  today: number | null;
  avg7: number | null;
  reason?: string; // set when there is no baseline (mean is null)
  status: OvernightStatus; // recorded / pending / not_recorded (see OVERNIGHT_PENDING_UNTIL)
  recorded_today: boolean; // false = today's record has no value, so `today` is null and the flag is unknown
  last_known?: { value: number; date: string }; // most recent reading in the last 14 days (context only)
}
export interface HrvBaseline extends Baseline {
  sd: number | null; // SAMPLE standard deviation (n - 1)
  low: number | null; // normal range = mean - 1 SD ...
  high: number | null; // ... to mean + 1 SD
}
// recorded = today's record has the value; pending = missing but still early (before OVERNIGHT_PENDING_UNTIL);
// not_recorded = missing and past the cut-off (watch not worn, or sync failed).
export type OvernightStatus = "recorded" | "pending" | "not_recorded";
export type Flag = boolean | null; // null = unknown (data missing), never "false"
export type Status = "green" | "amber" | "red";
export interface Readiness {
  status: Status;
  // The numbers the flags are judged on, so a reader does not have to copy them.
  thresholds: { rhr_up_bpm: number; rhr_up_days: number; short_sleep_hours: number; form_high_risk_below: number; pending_until: string; pending_until_text: string };
  flags_total: number; // how many flags the status is judged on (the four in `flags`)
  // Flags that could not be worked out and are NOT just waiting for an overnight sync: not_recorded overnight values
  // plus other gaps (e.g. too little baseline data, no form data). Excludes pending_flags.
  unknown_flags: number;
  // Flags that are unknown only because an overnight value (sleep, HRV, resting HR) is still pending. These are
  // left out of the status like unknown flags, but expected to fill in soon. unknown_flags + pending_flags + known = 4.
  pending_flags: number;
  summary: string;
  flags: { hrv_low: Flag; rhr_up: Flag; short_sleep: Flag; form_high_risk: Flag };
  hrv: HrvBaseline;
  restingHR: Baseline & { dates: string[] }; // the two days rhr_up looks at: yesterday and today
  sleep: {
    last_night_hours: number | null; // from today's record only
    date: string | null; // today's date when sleep was recorded
    status: OvernightStatus; // recorded / pending / not_recorded (see OVERNIGHT_PENDING_UNTIL)
    recorded_last_night: boolean;
    last_known?: { hours: number; date: string }; // most recent sleep in the last 14 days (context only)
  };
  // value = CTL - ATL (absolute); percent = value / CTL * 100; zone and flag use `mode`.
  form: { value: number | null; date: string | null; percent: number | null; zone: FormZone | null; mode: FormMode; bands: FormBand[] };
}

// The most recent usable value in the last 14 days (today included) from a daily series whose last item is today.
// `usable` lets a caller treat some values (a sleep of 0) as missing. Context only: never feeds a flag.
function lastKnown(values: (number | null)[], dates: string[], usable: (v: number) => boolean = () => true) {
  for (let i = values.length - 1; i >= values.length - LAST_KNOWN_DAYS && i >= 0; i--) {
    const v = values[i];
    if (v !== null && v !== undefined && usable(v)) return { value: v, date: dates[i] };
  }
  return undefined;
}

// Sample standard deviation (divides by n - 1).
function sampleSd(v: number[]): number {
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}

// Baseline from daily values (oldest first, null = no data). The 7-day average covers the last 7
// calendar days and needs at least 4 values (same rule as the trends rolling average).
function baseline(values: (number | null)[]): Omit<Baseline, "status"> & { known: number[] } {
  const known = values.filter((v): v is number => v !== null);
  const last7 = values.slice(-7).filter((v): v is number => v !== null);
  const out: Omit<Baseline, "status"> & { known: number[] } = {
    known,
    days: known.length,
    mean: null,
    today: values[values.length - 1] ?? null,
    recorded_today: (values[values.length - 1] ?? null) !== null,
    avg7: last7.length >= 4 ? round1(mean(last7)) : null,
  };
  if (known.length >= MIN_BASELINE_DAYS) out.mean = round1(mean(known));
  else out.reason = `only ${known.length} of the last ${BASELINE_DAYS} days have data (need ${MIN_BASELINE_DAYS})`;
  return out;
}

// Pure: wellness records (any order, `id` = YYYY-MM-DD) + today's date -> readiness.
// `pending` = it is still before OVERNIGHT_PENDING_UNTIL local time (see overnightPending()); default false.
export function computeReadiness(wellnessDays: any[], today: string, mode: FormMode = "percent", pending = false): Readiness {
  const statusOf = (recorded: boolean): OvernightStatus => (recorded ? "recorded" : pending ? "pending" : "not_recorded");
  const byDate = new Map<string, any>();
  for (const r of Array.isArray(wellnessDays) ? wellnessDays : []) {
    if (typeof r?.id === "string") byDate.set(r.id.slice(0, 10), r);
  }
  const dates: string[] = [];
  for (let i = BASELINE_DAYS - 1; i >= 0; i--) dates.push(shiftDate(today, -i)); // oldest first, ends today
  const series = (names: readonly string[]) => dates.map((d) => (byDate.has(d) ? firstNumber(byDate.get(d), names) : null));

  const hrvVals = series(FIELDS.hrv);
  const rhrVals = series(FIELDS.restingHR);

  // HRV: mean, sample SD, normal range = mean +/- 1 SD. `today` is today's record only (null if not recorded).
  const { known: hrvKnown, ...hrvBase } = baseline(hrvVals);
  const hrvToday = hrvVals[hrvVals.length - 1] ?? null;
  const hrv: HrvBaseline = { ...hrvBase, today: hrvToday, status: statusOf(hrvToday !== null), recorded_today: hrvToday !== null, sd: null, low: null, high: null };
  const hrvLast = lastKnown(hrvVals, dates);
  if (hrvLast) hrv.last_known = hrvLast;
  let exactLow: number | null = null; // flags compare against exact numbers, not the rounded ones shown
  if (hrv.mean !== null) {
    const sd = sampleSd(hrvKnown);
    exactLow = mean(hrvKnown) - sd;
    hrv.sd = round1(sd);
    hrv.low = round1(exactLow);
    hrv.high = round1(mean(hrvKnown) + sd);
  }
  const { known: rhrKnown, ...rhrBase } = baseline(rhrVals);
  const last = rhrVals.length - 1;
  const rhrToday = rhrVals[last];
  const restingHR: Readiness["restingHR"] = {
    ...rhrBase, status: statusOf(rhrToday !== null), recorded_today: rhrToday !== null, dates: dates.slice(-RHR_UP_DAYS),
  };
  const rhrLast = lastKnown(rhrVals, dates);
  if (rhrLast) restingHR.last_known = rhrLast;

  // Flag: HRV low = today's value below the normal range (strictly). No HRV today = unknown.
  const hrv_low: Flag = hrvToday === null || exactLow === null ? null : hrvToday < exactLow;

  // Flag: resting HR is 5+ bpm above the 60-day mean on each of the last RHR_UP_DAYS days (today and yesterday).
  // No value today = unknown (we never shift to yesterday + the day before). A known day below the line makes it false.
  let rhr_up: Flag = null;
  if (restingHR.mean !== null && rhrToday !== null) {
    const limit = mean(rhrKnown) + RHR_UP_BPM;
    const recent = rhrVals.slice(-RHR_UP_DAYS); // today is the last one, and it is known here
    if (recent.some((v) => v !== null && v < limit)) rhr_up = false;
    else if (recent.every((v) => v !== null)) rhr_up = true;
  }

  // Flag: last night under 6 h. A 0 means "not recorded", so it counts as missing. Today's record only.
  const sleepVals = series(FIELDS.sleepSecs);
  const sleepToday = sleepVals[sleepVals.length - 1];
  const sleepKnown = sleepToday !== null && sleepToday > 0 ? sleepToday : null;
  const short_sleep: Flag = sleepKnown === null ? null : sleepKnown < SHORT_SLEEP_SECS;
  const sleepLast = lastKnown(sleepVals, dates, (v) => v > 0);

  // Flag: form in the high_risk zone (percent of CTL or absolute, per mode), from the latest day that has both CTL and ATL.
  const ctl = series(FIELDS.ctl);
  const atl = series(FIELDS.atl);
  let form: number | null = null;
  let formPct: number | null = null;
  let formDate: string | null = null;
  for (let i = dates.length - 1; i >= 0; i--) {
    form = computeForm(ctl[i], atl[i]);
    if (form !== null) { formDate = dates[i]; formPct = formPercent(ctl[i], atl[i]); break; }
  }
  // In percent mode a CTL of 0 or less gives no percentage, so the zone (and flag) is unknown.
  const zone = formZone(mode === "percent" ? formPct : form, mode);
  const form_high_risk: Flag = zone === null ? null : zone === "high_risk";

  const flags = { hrv_low, rhr_up, short_sleep, form_high_risk };
  const values = Object.values(flags);
  const trueCount = values.filter((f) => f === true).length;
  // An unknown overnight flag whose value is missing today is "pending" before the cut-off. Only those are pending.
  const pendingNames: string[] = [];
  if (pending && hrv_low === null && hrvToday === null) pendingNames.push("HRV");
  if (pending && rhr_up === null && rhrToday === null) pendingNames.push("resting HR");
  if (pending && short_sleep === null && sleepKnown === null) pendingNames.push("sleep");
  const pending_flags = pendingNames.length;
  const unknown_flags = values.filter((f) => f === null).length - pending_flags;
  // Status uses known flags only (pending and unknown flags never count).
  const status: Status = form_high_risk === true || trueCount >= 2 ? "red" : trueCount === 1 ? "amber" : "green";

  const raised = Object.entries(flags).filter(([, f]) => f === true).map(([k]) => k);
  // Say WHY flags are unknown. Overnight ones usually just mean nothing was recorded last night.
  const missingLastNight: string[] = [];
  if (!pending && hrv_low === null && hrvToday === null) missingLastNight.push("HRV");
  if (!pending && rhr_up === null && rhrToday === null) missingLastNight.push("resting HR");
  if (!pending && short_sleep === null && sleepKnown === null) missingLastNight.push("sleep");
  const joinList = (l: string[], word = "and") => (l.length > 1 ? `${l.slice(0, -1).join(", ")} ${word} ${l[l.length - 1]}` : l[0]);
  const reasons: string[] = [];
  if (missingLastNight.length) reasons.push(`no ${joinList(missingLastNight, "or")} recorded last night`);
  const otherUnknown = Object.entries(flags).filter(([k, f]) => {
    if (f !== null) return false;
    return k === "form_high_risk" || (k === "hrv_low" && hrvToday !== null) || (k === "rhr_up" && rhrToday !== null) || (k === "short_sleep" && sleepKnown !== null);
  });
  if (otherUnknown.length) reasons.push("not enough other data for " + otherUnknown.map(([k]) => k).join(", "));
  // e.g. "GREEN: no flags raised; sleep pending (usually syncs by 10am); 1 of 4 flags unknown (no HRV recorded last night)."
  const summary =
    `${status.toUpperCase()}: ` + (raised.length ? `flags raised: ${raised.join(", ")}` : "no flags raised") +
    (pending_flags ? `; ${joinList(pendingNames)} pending (usually ${pending_flags > 1 ? "sync" : "syncs"} by ${cutoffText()})` : "") +
    (unknown_flags ? `; ${unknown_flags} of ${values.length} flags unknown (${reasons.join("; ")})` : "") + ".";

  const sleep: Readiness["sleep"] = {
    last_night_hours: sleepKnown === null ? null : round2(sleepKnown / 3600),
    date: sleepKnown === null ? null : today,
    status: statusOf(sleepKnown !== null),
    recorded_last_night: sleepKnown !== null,
  };
  if (sleepLast) sleep.last_known = { hours: round2(sleepLast.value / 3600), date: sleepLast.date };

  return {
    status,
    thresholds: {
      rhr_up_bpm: RHR_UP_BPM, rhr_up_days: RHR_UP_DAYS, short_sleep_hours: SHORT_SLEEP_SECS / 3600,
      form_high_risk_below: FORM_EDGES.optimal, pending_until: OVERNIGHT_PENDING_UNTIL, pending_until_text: cutoffText(),
    },
    flags_total: values.length,
    unknown_flags, pending_flags, summary, flags, hrv, restingHR, sleep,
    form: { value: form, date: formDate, percent: formPct, zone, mode, bands: formBands() },
  };
}

// Readiness from 60-day wellness records that were already fetched (no request).
export function readinessFromRecords(env: IntervalsEnv, records: unknown, now: Date = new Date()): Readiness {
  if (!Array.isArray(records)) throw new Error("Unexpected response from intervals.icu");
  return computeReadiness(records, todayFor(env, now), parseFormMode(env.FORM_BAND_MODE), overnightPending(now, timezoneOf(env)));
}
