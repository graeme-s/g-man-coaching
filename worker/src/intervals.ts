// Small client for the intervals.icu API. Reusable by the page endpoints and later by MCP tools.

export interface IntervalsEnv {
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
}

// The fetch function type, so tests can pass in a fake instead of calling the network.
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const BASE = "https://intervals.icu/api/v1";

// intervals.icu uses Basic auth with the fixed username "API_KEY" and your key as the password.
function authHeaders(env: IntervalsEnv): Record<string, string> {
  return {
    Authorization: "Basic " + btoa("API_KEY:" + env.INTERVALS_API_KEY),
    "Content-Type": "application/json",
  };
}

// GET a path under /athlete/<id>/ and return the parsed JSON.
// Like the original val, this does not check the HTTP status: whatever JSON comes back is returned.
export async function intervalsGet(
  env: IntervalsEnv,
  path: string,
  fetchFn: FetchFn = (input, init) => fetch(input, init),
): Promise<any> {
  const res = await fetchFn(`${BASE}/athlete/${env.INTERVALS_ATHLETE_ID}/${path}`, {
    headers: authHeaders(env),
  });
  return res.json();
}

// Format a Date as YYYY-MM-DD (UTC), the date format intervals.icu expects.
export function isoDate(d: Date): string {
  return d.toISOString().split("T")[0];
}

// Wellness record for one day.
export const getWellnessDay = (env: IntervalsEnv, date: string, f?: FetchFn) =>
  intervalsGet(env, `wellness/${date}`, f);

// Wellness records for a date range (inclusive).
export const getWellnessRange = (env: IntervalsEnv, oldest: string, newest: string, f?: FetchFn) =>
  intervalsGet(env, `wellness?oldest=${oldest}&newest=${newest}`, f);

// Activities for a date range (inclusive).
export const getActivities = (env: IntervalsEnv, oldest: string, newest: string, f?: FetchFn) =>
  intervalsGet(env, `activities?oldest=${oldest}&newest=${newest}`, f);
