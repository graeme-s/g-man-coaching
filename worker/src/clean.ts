// Strips empty values from MCP tool output (spec Principle 2: "empty fields stripped").
// ONE shared helper, applied in tools.ts only; the HTTP ?mode= JSON for the old page never goes through it.

// Removed: null, undefined, "" , {} and []. Kept: 0 and false (real values).
// Exception: arrays named in `keepEmptyArrays` stay as [] because "none" is an answer there
// (e.g. an empty activities list means "no activities", not "unknown").
// Array ELEMENTS are never dropped (positions matter, e.g. HR zone 1..n); objects inside arrays are cleaned.
export function stripEmpty(value: unknown, keepEmptyArrays: ReadonlySet<string> = new Set()): unknown {
  if (Array.isArray(value)) return value.map((v) => stripEmpty(v, keepEmptyArrays));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      const cleaned = stripEmpty(v, keepEmptyArrays);
      if (cleaned === null || cleaned === undefined || cleaned === "") continue;
      if (Array.isArray(cleaned) && cleaned.length === 0 && !keepEmptyArrays.has(key)) continue;
      if (typeof cleaned === "object" && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0) continue;
      out[key] = cleaned;
    }
    return out;
  }
  return value;
}
