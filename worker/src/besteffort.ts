// get_activity best_efforts (issue #49): the best average power for each asked duration INSIDE ONE ride,
// with when it started and the HR and decoupling for that stretch. Read-only GETs; no KV; the finished answer is cached
// for 1 hour in caches.default (key = activity + durations). Failures are never cached and never an error.
//
// Calls per duration (run side by side):
//   1. GET /api/v1/activity/{id}/best-efforts?stream=watts&duration=<secs>&count=1  -> BestEfforts.efforts[]
//   2. GET /api/v1/activity/{id}/interval-stats?start_index&end_index              -> HR and decoupling (src/intervalstats.ts)
// FALLBACK for step 2: if interval-stats fails, the SAME numbers come from the ride's streams (ONE shared streams call,
// the maths of get_activity_window). If the streams fail too, that entry has power and time only, with hr_unavailable.
// At most 5 durations -> at most 11 requests, well inside the free plan's 50 subrequests.
//
// FIELD TABLE. Names from the OpenAPI `Effort` schema (docs/intervals-openapi.json): start_index, end_index, average
// (watts), duration (secs), distance. ASSUMPTIONS (not yet seen live): `average` is average watts for a stream=watts
// search; start_index is a position in the 1 Hz streams (so start_secs = start_index unless the time stream says
// otherwise); efforts come best first (the best average is picked anyway).
import { type FetchFn, type IntervalsEnv, intervalsGetRoot } from "./intervals";
import { MIN_DECOUPLING_SECS } from "./activity";
import { type IntervalStats, getIntervalStats } from "./intervalstats";
import { STREAMS, type Streams, parseStreams, sliceByIndex, statsForSlice } from "./window";

export const MAX_BEST_EFFORTS = 5;            // durations per call (keeps requests and CPU small)
export const BEST_EFFORTS_CACHE_SECONDS = 3600;
export const BEST_EFFORTS_PATH = (id: string | number, secs: number) =>
  `activity/${encodeURIComponent(String(id))}/best-efforts?stream=watts&duration=${secs}&count=1`;

export interface BestEffort {
  secs: number;
  watts?: number; start_secs?: number; start_local?: string;
  avg_hr?: number; max_hr?: number; decoupling?: number;
  hr_unavailable?: true;   // power found, but HR could not be read from either source
  too_short?: true;        // the ride is shorter than this duration
  unavailable?: true;      // this duration's search failed
}

// Clean the asked durations: whole seconds 1.., no repeats, ascending, at most MAX_BEST_EFFORTS.
export function cleanDurations(input: unknown): number[] {
  if (!Array.isArray(input)) return [];
  const ok = input.map(Number).filter((n) => Number.isFinite(n) && n >= 1).map((n) => Math.round(n));
  return [...new Set(ok)].sort((a, b) => a - b).slice(0, MAX_BEST_EFFORTS);
}

// "2026-11-29T18:00:00" + 600 s -> "2026-11-29T18:10:00" (plain clock arithmetic on the athlete's local time).
export function addSecondsLocal(local: unknown, secs: number): string | undefined {
  if (typeof local !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(local)) return undefined;
  const d = new Date(local.slice(0, 19) + "Z");
  if (Number.isNaN(d.getTime())) return undefined;
  return new Date(d.getTime() + secs * 1000).toISOString().slice(0, 19);
}

const r1 = (v: number) => Math.round(v * 10) / 10;

// Pure: the best effort (highest average) from a best-efforts answer, or undefined if there is none.
// Throws if the answer is not shaped like BestEfforts.
export function pickBestEffort(data: any): { start_index: number; end_index: number; average: number } | undefined {
  if (!data || typeof data !== "object" || !Array.isArray(data.efforts)) throw new Error("unexpected best-efforts response");
  const good = data.efforts.filter((e: any) => Number.isFinite(e?.average) && Number.isInteger(e?.start_index) && Number.isInteger(e?.end_index));
  return good.sort((a: any, b: any) => b.average - a.average)[0];
}

// Fallback maths: the same numbers from the streams (ONE slice, no 60 s minimum).
function statsFromStreams(streams: Streams, startIndex: number, endIndex: number, secs: number): IntervalStats | undefined {
  const slice = sliceByIndex(streams, startIndex, endIndex);
  if (!slice) return undefined;
  const w = statsForSlice(streams, "seconds", slice, { decoupling: secs >= MIN_DECOUPLING_SECS });
  return { avg_hr: w.avg_hr, max_hr: w.max_hr, decoupling_pct: w.decoupling_pct, avg_power_w: w.avg_power_w };
}

type CacheLike = Pick<Cache, "match" | "put"> | null;

// The result for get_activity: { best_efforts: [...] } or { best_efforts_unavailable: true }. Never throws.
export async function getBestEfforts(
  env: IntervalsEnv, raw: any, durations: unknown, fetchFn?: FetchFn,
  cache: CacheLike = typeof caches !== "undefined" ? caches.default : null,
): Promise<Record<string, unknown>> {
  const secsList = cleanDurations(durations);
  if (!secsList.length) return {};                                  // nothing usable asked: same as off
  if (raw?.id === undefined || raw?.id === null) return { best_efforts_unavailable: true };
  // A ride we KNOW has no power stream can't have a best power.
  if (Array.isArray(raw.stream_types) && !raw.stream_types.includes(STREAMS.power)) return { best_efforts_unavailable: true };
  try {
    const key = new Request(`https://besteff.cache.invalid/?id=${encodeURIComponent(String(raw.id))}&d=${secsList.join(",")}`);
    const hit = await cache?.match(key);
    if (hit) return await hit.json();

    // The streams are fetched at most once, and only if some interval-stats call fails.
    let streamsOnce: Promise<Streams | undefined> | undefined;
    const streams = () => (streamsOnce ??= intervalsGetRoot(env, STREAMS.path(String(raw.id)), fetchFn).then(parseStreams).catch(() => undefined));

    const one = async (secs: number): Promise<BestEffort> => {
      let effort;
      try {
        effort = pickBestEffort(await intervalsGetRoot(env, BEST_EFFORTS_PATH(raw.id, secs), fetchFn));
      } catch {
        return { secs, unavailable: true };
      }
      if (!effort) return { secs, too_short: true };
      let stats: IntervalStats | undefined;
      let time: number[] | undefined;
      try {
        stats = await getIntervalStats(env, raw.id, effort.start_index, effort.end_index, fetchFn);
      } catch {
        const s = await streams();
        stats = s && statsFromStreams(s, effort.start_index, effort.end_index, secs);
        time = s?.time;
      }
      const startSecs = time?.[effort.start_index] ?? effort.start_index;
      const out: BestEffort = { secs, watts: r1(effort.average), start_secs: startSecs, start_local: addSecondsLocal(raw.start_date_local, startSecs) };
      if (!stats) return { ...out, hr_unavailable: true };
      out.avg_hr = stats.avg_hr;
      out.max_hr = stats.max_hr;
      if (secs >= MIN_DECOUPLING_SECS) out.decoupling = stats.decoupling_pct;
      return out;
    };
    const best_efforts = await Promise.all(secsList.map(one));

    if (best_efforts.every((b) => b.unavailable)) return { best_efforts_unavailable: true };
    const result = { best_efforts };
    // Only a complete answer is cached (an unavailable entry may work next time).
    if (!best_efforts.some((b) => b.unavailable || b.hr_unavailable)) {
      await cache?.put(key, new Response(JSON.stringify(result), {
        headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${BEST_EFFORTS_CACHE_SECONDS}` },
      }));
    }
    return result;
  } catch {
    return { best_efforts_unavailable: true };
  }
}
