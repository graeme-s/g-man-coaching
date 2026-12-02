// THE WELLNESS SCALE TABLE (issue #64). This is the ONE place that says which word means which number.
// It has no imports on purpose: both the write guard (writes.ts) and the tool (wellnesswrite.ts) read it.
//
// CALIBRATED 2 Dec 2026 from the intervals.icu wellness screen, which prints the stored number (1 to 4) above each
// column. EVERY field is 1 to 4 and 1 is ALWAYS the best option, including motivation (1 = EXTREME motivation):
//   soreness, fatigue, stress   1 LOW     2 AVG     3 HIGH    4 EXTREME
//   mood                        1 GREAT   2 GOOD    3 OK      4 GRUMPY
//   motivation                  1 EXTREME 2 HIGH    3 AVG     4 LOW
//   injury                      1 NONE    2 NIGGLE  3 POOR    4 INJURED
// The words are the screen's own words, so Claude uses exactly what the athlete sees. (The earlier guess, 1 to 5 with a
// higher number = more, would have stored mood and motivation back to front.)
// This file is the only thing that has to change if Intervals ever changes its scale; the guard and the tool follow it.

export const SUBJECTIVE_FIELDS = ["soreness", "fatigue", "stress", "mood", "motivation", "injury"] as const;
export type SubjectiveField = (typeof SUBJECTIVE_FIELDS)[number];

// The numbers the guard accepts (whole numbers, inclusive).
export const SCALE_MIN = 1;
export const SCALE_MAX = 4;

// ---- THE TABLE (calibrated 2 Dec 2026): word -> number, per field, best first ----
const AMOUNT = { low: 1, avg: 2, high: 3, extreme: 4 } as const; // soreness, fatigue, stress: how much of a bad thing
export const WELLNESS_WORDS: Record<SubjectiveField, Record<string, number>> = {
  soreness: AMOUNT,
  fatigue: AMOUNT,
  stress: AMOUNT,
  mood: { great: 1, good: 2, ok: 3, grumpy: 4 },
  motivation: { extreme: 1, high: 2, avg: 3, low: 4 },
  injury: { none: 1, niggle: 2, poor: 3, injured: 4 },
};
// ---- end of table ----

export const wordsFor = (field: SubjectiveField): string[] => Object.keys(WELLNESS_WORDS[field]);

// "Very high", "very-high" and "VERY_HIGH" all mean very_high.
// "average" is accepted for the screen's "AVG".
const tidyWord = (w: string) => { const t = w.trim().toLowerCase().replace(/[\s-]+/g, "_"); return t === "average" ? "avg" : t; };

// Word -> number for one field, or undefined when the word is not on that field's list.
export function wordToNumber(field: SubjectiveField, word: string): number | undefined {
  const n = WELLNESS_WORDS[field][tidyWord(word)];
  return n === undefined ? undefined : n;
}

// Number -> word (for showing the stored value back); undefined when the number is not on the table.
export function numberToWord(field: SubjectiveField, n: unknown): string | undefined {
  return Object.entries(WELLNESS_WORDS[field]).find(([, v]) => v === n)?.[0];
}
