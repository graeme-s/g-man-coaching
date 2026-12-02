// THE WELLNESS SCALE TABLE (issue #64). This is the ONE place that says which word means which number.
// It has no imports on purpose: both the write guard (writes.ts) and the tool (wellnesswrite.ts) read it.
//
// *** UNCONFIRMED. DO NOT ENABLE THE `wellness` GROUP UNTIL THIS TABLE HAS BEEN CALIBRATED. ***
// Nobody has yet seen what intervals.icu stores when the athlete picks a value on its screen. Two things are NOT known:
//   (a) the RANGE (this table assumes whole numbers 1 to 5; the Intervals screen may use 1 to 4), and
//   (b) the DIRECTION (this table assumes a higher number = MORE of the thing, so soreness 5 = extreme soreness and
//       mood 5 = very high mood. Intervals may instead treat 1 as the good end for some fields).
// HOW TO CALIBRATE: in intervals.icu set each of soreness, fatigue, stress, mood, motivation and injury ONCE by hand
// (pick the lowest option, then the highest, on a spare day), read the numbers back (set_wellness_notes with dry_run
// shows today's raw stored values in `raw_today`), then correct the table below and SCALE_MIN / SCALE_MAX.
// This file is the only thing that has to change; the guard and the tool follow it.

export const SUBJECTIVE_FIELDS = ["soreness", "fatigue", "stress", "mood", "motivation", "injury"] as const;
export type SubjectiveField = (typeof SUBJECTIVE_FIELDS)[number];

// The numbers the guard accepts (whole numbers, inclusive). UNCONFIRMED: see above.
export const SCALE_MIN = 1;
export const SCALE_MAX = 5;

// ---- THE TABLE (UNCONFIRMED): word -> number, per field ----
const AMOUNT = { none: 1, low: 2, moderate: 3, high: 4, extreme: 5 } as const; // "how much of a bad thing"
const QUALITY = { very_low: 1, low: 2, moderate: 3, high: 4, very_high: 5 } as const; // "how good is it"
export const WELLNESS_WORDS: Record<SubjectiveField, Record<string, number>> = {
  soreness: AMOUNT,
  fatigue: AMOUNT,
  stress: AMOUNT,
  injury: AMOUNT,
  mood: QUALITY,
  motivation: QUALITY,
};
// ---- end of table ----

export const wordsFor = (field: SubjectiveField): string[] => Object.keys(WELLNESS_WORDS[field]);

// "Very high", "very-high" and "VERY_HIGH" all mean very_high.
const tidyWord = (w: string) => w.trim().toLowerCase().replace(/[\s-]+/g, "_");

// Word -> number for one field, or undefined when the word is not on that field's list.
export function wordToNumber(field: SubjectiveField, word: string): number | undefined {
  const n = WELLNESS_WORDS[field][tidyWord(word)];
  return n === undefined ? undefined : n;
}

// Number -> word (for showing the stored value back); undefined when the number is not on the table.
export function numberToWord(field: SubjectiveField, n: unknown): string | undefined {
  return Object.entries(WELLNESS_WORDS[field]).find(([, v]) => v === n)?.[0];
}
