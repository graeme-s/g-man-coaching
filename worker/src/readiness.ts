// Readiness: should a test or hard session go ahead today? (spec "Readiness", issue #20)
// Computed on the fly from ONE 60-day wellness fetch. Nothing is stored.
// The maths is in the pure function computeReadiness() (easy to test); getReadiness() does the fetch.
import { type FetchFn, type IntervalsEnv, getWellnessRange, shiftDate, todayFor } from "./intervals";
import { type FormMode, type FormZone, formPercent, formZone, parseFormMode } from "./form";
import { FIELDS, computeForm, firstNumber } from "./trends";

export const BASELINE_DAYS = 60;
export const MIN_BASELINE_DAYS = 14; // fewer days of data than this: no baseline (null + a reason)
const RHR_UP_BPM = 5; // rhr_up: at least this far above the 60-day mean...
const SHORT_SLEEP_SECS = 6 * 3600; // short_sleep: strictly under 6 h
// form_high_risk: form zone is high_risk (percent mode: form% < -30; absolute mode: CTL - ATL < -30). See form.ts.

// CONFIRMED (real data, 1 Dec 2026): last night's sleep is stored on TODAY's wellness record once the watch has synced.
// Early in the morning today's record can still be empty (no HRV, resting HR or sleep yet), so hrv_low and short_sleep use
// "today's value, else yesterday's" (never older) and say which date they used. Field names are the shared FIELDS table in
// trends.ts (hrv via HRV_FIELDS, restingHR, sleepSecs, ctl, atl).

export interface Baseline {
  days: number | null; // how many days of data the baseline used (60-day window)
  mean: number | null;
  today: number | null;
  avg7: number | null;
  reason?: string; // set when there is no baseline (mean is null)
  date?: string; // the day `today` really came from: today's date, or yesterday's when today's record had no value yet
}
export interface HrvBaseline extends Baseline {
  sd: number | null; // SAMPLE standard deviation (n - 1)
  low: number | null; // normal range = mean - 1 SD ...
  high: number | null; // ... to mean + 1 SD
}
export type Flag = boolean | null; // null = unknown (data missing), never "false"
export type Status = "green" | "amber" | "red";
export interface Readiness {
  status: Status;
  unknown_flags: number;
  summary: string;
  flags: { hrv_low: Flag; rhr_up: Flag; short_sleep: Flag; form_high_risk: Flag };
  hrv: HrvBaseline;
  restingHR: Baseline & { dates: string[] }; // the days rhr_up looked at (today + yesterday, or yesterday + the day before)
  sleep: { last_night_hours: number | null; date: string | null }; // date = the record the sleep came from
  // value = CTL - ATL (absolute); percent = value / CTL * 100; zone and flag use `mode`.
  form: { value: number | null; date: string | null; percent: number | null; zone: FormZone | null; mode: FormMode };
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
// Today's value, else yesterday's (never older), from a daily series whose last item is today. `usable` lets a caller
// treat some values (a sleep of 0) as missing. Returns the value and the date it came from.
function todayElseYesterday(values: (number | null)[], dates: string[], usable: (v: number) => boolean = () => true) {
  for (const back of [0, 1]) {
    const i = values.length - 1 - back;
    const v = values[i];
    if (v !== null && v !== undefined && usable(v)) return { value: v, date: dates[i] };
  }
  return { value: null, date: null };
}
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;

// Sample standard deviation (divides by n - 1).
function sampleSd(v: number[]): number {
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
}

// Baseline from daily values (oldest first, null = no data). The 7-day average covers the last 7
// calendar days and needs at least 4 values (same rule as the trends rolling average).
function baseline(values: (number | null)[]): Baseline & { known: number[] } {
  const known = values.filter((v): v is number => v !== null);
  const last7 = values.slice(-7).filter((v): v is number => v !== null);
  const out: Baseline & { known: number[] } = {
    known,
    days: known.length,
    mean: null,
    today: values[values.length - 1] ?? null,
    avg7: last7.length >= 4 ? round1(mean(last7)) : null,
  };
  if (known.length >= MIN_BASELINE_DAYS) out.mean = round1(mean(known));
  else out.reason = `only ${known.length} of the last ${BASELINE_DAYS} days have data (need ${MIN_BASELINE_DAYS})`;
  return out;
}

// Pure: wellness records (any order, `id` = YYYY-MM-DD) + today's date -> readiness.
export function computeReadiness(wellnessDays: any[], today: string, mode: FormMode = "percent"): Readiness {
  const byDate = new Map<string, any>();
  for (const r of Array.isArray(wellnessDays) ? wellnessDays : []) {
    if (typeof r?.id === "string") byDate.set(r.id.slice(0, 10), r);
  }
  const dates: string[] = [];
  for (let i = BASELINE_DAYS - 1; i >= 0; i--) dates.push(shiftDate(today, -i)); // oldest first, ends today
  const series = (names: readonly string[]) => dates.map((d) => (byDate.has(d) ? firstNumber(byDate.get(d), names) : null));

  const hrvVals = series(FIELDS.hrv);
  const rhrVals = series(FIELDS.restingHR);

  // HRV: mean, sample SD, normal range = mean +/- 1 SD.
  const { known: hrvKnown, ...hrvBase } = baseline(hrvVals);
  // The HRV "today" is today's value, else yesterday's (see the note at the top).
  const hrvNow = todayElseYesterday(hrvVals, dates);
  const hrv: HrvBaseline = { ...hrvBase, today: hrvNow.value, sd: null, low: null, high: null };
  if (hrvNow.date) hrv.date = hrvNow.date;
  let exactLow: number | null = null; // flags compare against exact numbers, not the rounded ones shown
  if (hrv.mean !== null) {
    const sd = sampleSd(hrvKnown);
    exactLow = mean(hrvKnown) - sd;
    hrv.sd = round1(sd);
    hrv.low = round1(exactLow);
    hrv.high = round1(mean(hrvKnown) + sd);
  }
  const { known: rhrKnown, ...rhrBase } = baseline(rhrVals);
  // Which two days rhr_up reads: today + yesterday, or yesterday + the day before when today has no value yet.
  const last = rhrVals.length - 1;
  const rhrStart = rhrVals[last] === null ? last - 1 : last;
  const rhrDays = [rhrStart, rhrStart - 1];
  const restingHR = { ...rhrBase, dates: rhrDays.map((i) => dates[i]).reverse() };

  // Flag: HRV low = today's value (else yesterday's) below the normal range (strictly).
  const hrv_low: Flag = hrv.today === null || exactLow === null ? null : hrv.today < exactLow;

  // Flag: resting HR is 5+ bpm above the 60-day mean on both of the two days chosen above.
  // One day clearly below the line makes it false even if the other day is missing.
  let rhr_up: Flag = null;
  if (restingHR.mean !== null) {
    const limit = mean(rhrKnown) + RHR_UP_BPM;
    const two = rhrDays.map((i) => rhrVals[i]);
    if (two.some((v) => v !== null && v < limit)) rhr_up = false;
    else if (two.every((v) => v !== null)) rhr_up = true;
  }

  // Flag: last night under 6 h. A 0 means "not recorded", so it counts as missing. Today's record, else yesterday's.
  const sleepNow = todayElseYesterday(series(FIELDS.sleepSecs), dates, (v) => v > 0);
  const sleepKnown = sleepNow.value;
  const short_sleep: Flag = sleepKnown === null ? null : sleepKnown < SHORT_SLEEP_SECS;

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
  const unknown_flags = values.filter((f) => f === null).length;
  // Status uses known flags only.
  const status: Status = form_high_risk === true || trueCount >= 2 ? "red" : trueCount === 1 ? "amber" : "green";

  const raised = Object.entries(flags).filter(([, f]) => f === true).map(([k]) => k);
  const summary =
    `${status.toUpperCase()}: ` + (raised.length ? `flags raised: ${raised.join(", ")}` : "no flags raised") +
    (unknown_flags ? `; ${unknown_flags} of 4 flags unknown (missing data)` : "") + ".";

  return {
    status, unknown_flags, summary, flags, hrv, restingHR,
    sleep: { last_night_hours: sleepKnown === null ? null : round2(sleepKnown / 3600), date: sleepNow.date },
    form: { value: form, date: formDate, percent: formPct, zone, mode },
  };
}

// One intervals.icu call: the 60 days ending today (athlete's timezone).
export async function getReadiness(env: IntervalsEnv, now: Date = new Date(), fetchFn?: FetchFn): Promise<Readiness> {
  const today = todayFor(env, now);
  const records = await getWellnessRange(env, shiftDate(today, -(BASELINE_DAYS - 1)), today, fetchFn);
  if (!Array.isArray(records)) throw new Error("Unexpected response from intervals.icu");
  return computeReadiness(records, today, parseFormMode(env.FORM_BAND_MODE));
}
