// Helpers every read tool uses to build its MCP response.
import { type IntervalsEnv } from "../intervals";
import { stripEmpty } from "../clean";
import { asOf } from "../time";
import { mapActivity } from "../snapshot";

// Arrays that stay as [] when empty: "none" is a real answer for these lists.
const KEEP_EMPTY = new Set(["recentActivities", "activities", "series", "possible_duplicates", "weeks", "events", "efforts", "efforts_5k"]);

// Arrays whose objects keep their null fields: null is the answer there (an open end of a band).
const KEEP_NULLS_IN = new Set(["bands"]);

// Wrap a result as an MCP tool response: structured data plus the same JSON as text.
// Adds as_of (local time) and strips empty fields with the one shared helper (clean.ts).
// stripEmpty also does the JSON round-trip's job: no undefined fields reach the output.
export function ok(env: IntervalsEnv, now: Date, data: object) {
  const structuredContent = stripEmpty({ as_of: asOf(now, env.TIMEZONE), ...data }, KEEP_EMPTY, KEEP_NULLS_IN) as Record<string, unknown>;
  return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

// Tool view of an activity: the shared activity mapping plus the local start time.
export const toolActivity = (a: any) => ({ ...mapActivity(a), startLocal: a.start_date_local });

// Turn a thrown error into an MCP tool error (instead of crashing the request).
export function fail(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }] };
}

// The one error wrapper for read tools: runs the handler and turns anything it throws into an MCP tool error.
export function withErrors<A extends unknown[], R>(run: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R | ReturnType<typeof fail>> => {
    try {
      return await run(...args);
    } catch (err) {
      return fail(err);
    }
  };
}
