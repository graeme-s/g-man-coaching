// Strips empty values from MCP tool output (spec Principle 2: "empty fields stripped").
// ONE shared helper, applied in tools.ts only.

// Removed: null, undefined, "" , {} and []. Kept: 0 and false (real values).
// Exception: arrays named in `keepEmptyArrays` stay as [] because "none" is an answer there
// (e.g. an empty activities list means "no activities", not "unknown").
// Array ELEMENTS are never dropped (positions matter, e.g. HR zone 1..n); objects inside arrays are cleaned.
// Exception: objects inside an array named in `keepNullsIn` keep their null fields (null = "open end", e.g. form.bands).
export function stripEmpty(value: unknown, keepEmptyArrays: ReadonlySet<string> = new Set(), keepNullsIn: ReadonlySet<string> = new Set(), keepNulls = false): unknown {
  if (Array.isArray(value)) return value.map((v) => stripEmpty(v, keepEmptyArrays, keepNullsIn, keepNulls));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (v === null && keepNulls) { out[key] = null; continue; }
      const cleaned = stripEmpty(v, keepEmptyArrays, keepNullsIn, keepNullsIn.has(key));
      if (cleaned === null || cleaned === undefined || cleaned === "") continue;
      if (Array.isArray(cleaned) && cleaned.length === 0 && !keepEmptyArrays.has(key)) continue;
      if (typeof cleaned === "object" && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0) continue;
      out[key] = cleaned;
    }
    return out;
  }
  return value;
}
