// Small client for the intervals.icu API. Reusable by the page endpoints and later by MCP tools.

export interface IntervalsEnv {
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
  // Athlete's timezone for working out "today" (optional; defaults to Europe/London).
  TIMEZONE?: string;
  // Form band mode: "percent" (default) or "absolute" (plain var in wrangler.toml).
  FORM_BAND_MODE?: string;
}

// HRV field names in wellness records, in priority order. Used by BOTH the snapshot and trends,
// so the page and Claude's trends always show the same HRV. (Issue #14: field names not yet
// confirmed against real data; change the order or names here if the HRV tile is empty.)
export const HRV_FIELDS = ["hrv", "hrv4TrainingHRV", "hrvSDNN"] as const;

// Thrown when intervals.icu answers with an error status (401, 500...). Carries the status code and, when intervals.icu
// explained itself, a short cleaned-up `detail` (its error text). NEVER the URL, API key or auth header.
export class IntervalsError extends Error {
  constructor(public status: number, public detail?: string) {
    super(`intervals.icu returned ${status}`);
  }
  // "status 422" or "status 422: <detail>": the text the tools put inside their "intervals.icu refused ..." sentences.
  get statusText(): string {
    return this.detail ? `status ${this.status}: ${this.detail}` : `status ${this.status}`;
  }
}

export const MAX_ERROR_DETAIL = 300;

// Make an error body safe and short to show: HTML tags, control characters and newlines removed, whitespace collapsed,
// the first 300 characters kept, and the API key (and the Basic auth value built from it) blanked out if it ever appears.
export function cleanErrorDetail(raw: string, secrets: string[] = []): string | undefined {
  let t = raw;
  for (const s of secrets) if (s) t = t.split(s).join("[removed]");
  t = t.replace(/<[^>]*>/g, " ").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t === "" ? undefined : t.slice(0, MAX_ERROR_DETAIL);
}

// Build the IntervalsError for a failed response, reading its body (never throws: a body that can't be read gives no detail).
export async function errorFromResponse(res: Response, env: IntervalsEnv): Promise<IntervalsError> {
  let detail: string | undefined;
  try {
    const key = env.INTERVALS_API_KEY;
    const secrets = key ? [key, btoa("API_KEY:" + key)] : [];
    detail = cleanErrorDetail(await res.text(), secrets);
  } catch { /* no readable body */ }
  return new IntervalsError(res.status, detail);
}

// The fetch function type, so tests can pass in a fake instead of calling the network.
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export const BASE = "https://intervals.icu/api/v1";

// How long to wait for intervals.icu before giving up (reads, writes) and for GitHub sign-in calls.
export const READ_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 20_000;
export const GITHUB_TIMEOUT_MS = 10_000;

// Thrown when the other side did not answer in time.
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

// Tests only: use this many milliseconds instead of the real limits, so a timeout test does not wait 15 s.
let timeoutOverrideMs: number | undefined;
export function setTimeoutOverrideForTests(ms: number | undefined): void {
  timeoutOverrideMs = ms;
}

// Call fetchFn with a time limit. The request is told to abort (merged with any signal already in init), and we also
// stop waiting at the limit even if the fetch function ignores the signal. On timeout this throws TimeoutError(message).
export async function timedFetch(
  fetchFn: FetchFn,
  url: string,
  init: RequestInit | undefined,
  ms: number,
  message: string,
): Promise<Response> {
  const limit = timeoutOverrideMs ?? ms;
  const controller = new AbortController();
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(message));
    }, limit);
  });
  try {
    return await Promise.race([fetchFn(url, { ...init, signal }), timedOut]);
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof TimeoutError)) throw new TimeoutError(message);
    throw err;
  } finally {
    clearTimeout(timer as any);
  }
}

const READ_TIMEOUT_MESSAGE = "intervals.icu did not answer within 15 s";

// intervals.icu uses Basic auth with the fixed username "API_KEY" and your key as the password.
export function authHeaders(env: IntervalsEnv): Record<string, string> {
  return {
    Authorization: "Basic " + btoa("API_KEY:" + env.INTERVALS_API_KEY),
    "Content-Type": "application/json",
  };
}

// GET a path under /athlete/<id>/ and return the parsed JSON.
// A non-OK HTTP status throws an IntervalsError (the val used to ignore it and return blank data).
export async function intervalsGet(
  env: IntervalsEnv,
  path: string,
  fetchFn: FetchFn = (input, init) => fetch(input, init),
): Promise<any> {
  const res = await timedFetch(fetchFn, `${BASE}/athlete/${env.INTERVALS_ATHLETE_ID}/${path}`, {
    headers: authHeaders(env),
  }, READ_TIMEOUT_MS, READ_TIMEOUT_MESSAGE);
  if (!res.ok) throw await errorFromResponse(res, env);
  return res.json();
}

// GET a path at the API root (not under /athlete/<id>/), e.g. `activity/123`.
// ASSUMPTION: single-activity endpoints live at the root. Same error handling as intervalsGet.
export async function intervalsGetRoot(
  env: IntervalsEnv,
  path: string,
  fetchFn: FetchFn = (input, init) => fetch(input, init),
): Promise<any> {
  const res = await timedFetch(fetchFn, `${BASE}/${path}`, { headers: authHeaders(env) }, READ_TIMEOUT_MS, READ_TIMEOUT_MESSAGE);
  if (!res.ok) throw await errorFromResponse(res, env);
  return res.json();
}

// Format a Date as YYYY-MM-DD (UTC), the date format intervals.icu expects.
export function isoDate(d: Date): string {
  return d.toISOString().split("T")[0];
}

export const DEFAULT_TIMEZONE = "Europe/London";

// The calendar date (YYYY-MM-DD) of a moment in the athlete's timezone.
// Near midnight this can differ from the UTC date (e.g. 23:30 UTC in summer is already tomorrow in London).
export function localDate(now: Date, timeZone: string = DEFAULT_TIMEZONE): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// THE timezone rule: a TIMEZONE value that is unset or empty means the default.
export const resolveTimezone = (timeZone?: string): string => timeZone || DEFAULT_TIMEZONE;

// The athlete's timezone from the env setting.
export const timezoneOf = (env: Pick<IntervalsEnv, "TIMEZONE">): string => resolveTimezone(env.TIMEZONE);

// Today in the athlete's timezone, from the env setting.
export const todayFor = (env: IntervalsEnv, now: Date) => localDate(now, timezoneOf(env));

// Move a YYYY-MM-DD date by a number of whole days (calendar maths, so no daylight-saving surprises).
export function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

// Monday of the ISO week that holds a YYYY-MM-DD date (shared by the weekly summary and the weekly plan).
export function weekStartOf(date: string): string {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return shiftDate(date, -((dow + 6) % 7));
}

// Wellness record for one day.
// If there is no record yet for that day (e.g. early morning), intervals.icu may answer 404:
// treat that as an empty day, not an error, so the page still loads.
export async function getWellnessDay(env: IntervalsEnv, date: string, f?: FetchFn): Promise<any> {
  try {
    return await intervalsGet(env, `wellness/${date}`, f);
  } catch (err) {
    if (err instanceof IntervalsError && err.status === 404) return {};
    throw err;
  }
}

// The `fields=` part of a list query ("" when no list is given, which returns whole records).
// intervals.icu then returns only those fields and leaves out the ones that are null.
// Each caller owns its list (next to the code that reads the fields), so a field the code needs must be in it.
export const fieldsQuery = (fields?: readonly string[]) =>
  fields?.length ? `&fields=${[...new Set(fields)].map(encodeURIComponent).join(",")}` : "";

// Wellness records for a date range (inclusive). `fields` = the only fields to return (default: whole records).
export const getWellnessRange = (env: IntervalsEnv, oldest: string, newest: string, f?: FetchFn, fields?: readonly string[]) =>
  intervalsGet(env, `wellness?oldest=${oldest}&newest=${newest}${fieldsQuery(fields)}`, f);

// Activities for a date range (inclusive). `fields` = the only fields to return (default: whole records).
export const getActivities = (env: IntervalsEnv, oldest: string, newest: string, f?: FetchFn, fields?: readonly string[]) =>
  intervalsGet(env, `activities?oldest=${oldest}&newest=${newest}${fieldsQuery(fields)}`, f);
