// STRUCTURED WORKOUT STEPS (issue #76). Claude passes steps as DATA; only this file turns them into Intervals' workout text syntax.
// The text goes into the event's `description`: intervals.icu parses step lines there into a structured workout (`workout_doc`), and a
// structured workout is what reaches Zwift and Garmin. A plain-text description does not.
//
// WHAT IS WRITTEN (one step per line, after the athlete's plain text, with a blank line between the two):
//     Ramp test, easy warm up first.
//
//     - Warmup 10m 55%
//     - 5m ramp 50-75% 90rpm
//
//     3x
//     - 90s 120%
//     - 3m 50%
//
//     - Cooldown 5m 50%
//   A repeat is the line `Nx` followed by its step lines; a blank line goes before and after the block.
//
// ASSUMPTIONS TABLE
//   - CONFIRMED live (2 Dec 2026): a description whose lines are `- 10m 55%`, `- 30m 65%`, `- 5m 50%` is parsed into a structured workout and
//     reaches BOTH Zwift and Garmin (upload switched on in Intervals > Connections). A plain-text description reaches neither.
//   - KEPT UNCONFIRMED (not in docs/intervals-openapi.json, which has no workout-text examples; needs a live write of a test workout): the ramp form
//     `- 10m ramp 50-75%`, the cadence form `- 5m 65% 90rpm`, a label in front of the duration `- Warmup 10m 55%`, seconds `- 90s 120%`,
//     and the repeat block `3x` plus its step lines. They are Intervals' documented forms, but only `- Nm P%` is proven. If one is not
//     parsed, the read-back shows `structured: false` (or fewer steps) and the athlete is told.
//   - DURATIONS: a whole number of minutes is written `Nm` (10m). A half minute is written in SECONDS (`Ns`, 1.5 minutes = 90s), because one
//     unit per step is the least ambiguous form. (KEPT UNCONFIRMED, like all seconds.)
//   - Percentages are whole numbers of FTP (the athlete's FTP in Intervals); the Worker never converts to watts.
import { z } from "zod";

export const MAX_STEP_ITEMS = 20;
export const MAX_REPEAT_STEPS = 10;
export const MAX_STEPS_MINUTES = 360;
export const MAX_FREE_TEXT = 1000; // the athlete's plain text; the rendered steps come on top of this
export const MAX_DESCRIPTION_WITH_STEPS = 4000; // free text plus the rendered block (20 repeats of 10 steps need more than 1000)

// A label is plain words: letters and single spaces only (no digits, dashes, colons or anything Intervals could read as syntax).
const LABEL = /^[A-Za-z]+(?: [A-Za-z]+)*$/;

const halfMinute = (v: number) => Number.isInteger(v * 2);

export const stepSchema = z.strictObject({
  minutes: z.number().min(1).max(240).refine(halfMinute, "minutes must be a whole or half number").describe("Length in minutes, 1 to 240, whole or .5"),
  pct_ftp: z.number().int().min(40).max(150).describe("Intensity as a whole percent of FTP, 40 to 150"),
  pct_ftp_to: z.number().int().min(40).max(150).optional().describe("Optional: the END intensity, which makes this step a ramp from pct_ftp to pct_ftp_to"),
  cadence: z.number().int().min(50).max(130).optional().describe("Optional target cadence in rpm, 50 to 130"),
  label: z.string().max(40).regex(LABEL, "label must be plain words (letters and spaces only)").optional().describe("Optional short name, e.g. Warmup. Letters and spaces only, max 40"),
});

export const repeatSchema = z.strictObject({
  repeat: z.number().int().min(2).max(20).describe("How many times to repeat the steps, 2 to 20"),
  steps: z.array(stepSchema).min(1).max(MAX_REPEAT_STEPS).describe("The steps inside the repeat (1 to 10). A repeat cannot contain another repeat"),
});

export type Step = z.infer<typeof stepSchema>;
export type Repeat = z.infer<typeof repeatSchema>;
export type StepItem = Step | Repeat;

export const stepsSchema = z.array(z.union([stepSchema, repeatSchema])).min(1).max(MAX_STEP_ITEMS).superRefine((items, ctx) => {
  const mins = totalMinutes(items as StepItem[]);
  if (mins > MAX_STEPS_MINUTES) ctx.addIssue({ code: "custom", message: `the steps add up to ${mins} minutes; the most is ${MAX_STEPS_MINUTES}` });
});

const isRepeat = (i: StepItem): i is Repeat => "repeat" in i;

// Total minutes with repeats expanded.
export function totalMinutes(items: StepItem[]): number {
  return items.reduce((sum, i) => sum + (isRepeat(i) ? i.repeat * i.steps.reduce((s, x) => s + x.minutes, 0) : i.minutes), 0);
}
// Total seconds with repeats expanded: this is the session's moving_time.
export const totalSeconds = (items: StepItem[]) => Math.round(totalMinutes(items) * 60);

// Checks steps that came from anywhere (a tool call does not always pass through the zod schema). Throws Error with a plain message.
export function parseSteps(input: unknown): StepItem[] {
  const r = stepsSchema.safeParse(input);
  if (!r.success) {
    const i = r.error.issues[0];
    const where = i.path.length ? ` (at steps[${i.path.join("][")}])` : "";
    throw new Error(`the steps are not valid: ${i.message}${where}`);
  }
  return r.data as StepItem[];
}

// ---------------------------------------------------------------------------------------------
// RENDERING: the one pure function that writes Intervals' workout syntax.
// ---------------------------------------------------------------------------------------------
const duration = (minutes: number) => (Number.isInteger(minutes) ? `${minutes}m` : `${Math.round(minutes * 60)}s`);

function stepLine(s: Step): string {
  const intensity = s.pct_ftp_to !== undefined ? `ramp ${s.pct_ftp}-${s.pct_ftp_to}%` : `${s.pct_ftp}%`;
  return `- ${s.label ? `${s.label} ` : ""}${duration(s.minutes)} ${intensity}${s.cadence !== undefined ? ` ${s.cadence}rpm` : ""}`;
}

// Steps in, text block out (no description, no trailing newline). The input is checked first, so a bad step throws.
export function renderSteps(input: unknown): string {
  const items = parseSteps(input);
  const out: string[] = [];
  const blank = () => { if (out.length && out[out.length - 1] !== "") out.push(""); };
  for (const item of items) {
    if (isRepeat(item)) {
      blank(); // blank line before a repeat block
      out.push(`${item.repeat}x`, ...item.steps.map(stepLine));
      out.push(""); // and after it
    } else out.push(stepLine(item));
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------
// THE DESCRIPTION: plain text first, then a blank line, then the step block.
// ---------------------------------------------------------------------------------------------
// A line Intervals would read as a step or a repeat: it starts with "-", or is just "3x".
export const isStepLike = (line: string) => { const t = line.trim(); return t.startsWith("-") || /^\d+\s*x$/i.test(t); };
// Exactly the lines this file writes (used to check a description that arrives at the guard).
const WRITTEN_STEP = /^- (?:[A-Za-z]+(?: [A-Za-z]+)* )?\d+[ms] (?:ramp \d+-\d+%|\d+%)(?: \d+rpm)?$/;
const WRITTEN_REPEAT = /^\d+x$/;

// Splits a stored description at its first step-like line: { text: the plain part, block: the steps (or "") }.
export function splitDescription(description: string | undefined): { text: string; block: string } {
  const lines = (description ?? "").split("\n");
  const at = lines.findIndex(isStepLike);
  if (at < 0) return { text: (description ?? "").trim(), block: "" };
  return { text: lines.slice(0, at).join("\n").trim(), block: lines.slice(at).join("\n").trim() };
}

export const composeDescription = (text: string | undefined, block: string | undefined): string | undefined => {
  const parts = [text?.trim(), block?.trim()].filter((p): p is string => !!p);
  return parts.length ? parts.join("\n\n") : undefined;
};

// The athlete's free text may not contain step syntax: only the Worker writes it. Returns the problem, or undefined if fine.
export function freeTextProblem(text: string | undefined): string | undefined {
  const bad = (text ?? "").split("\n").find(isStepLike);
  return bad === undefined ? undefined
    : `the description has a line that looks like workout syntax ("${bad.trim().slice(0, 40)}"). Write plain sentences, and give the structure as steps instead.`;
}

// The last line of defence, called by the write guard on every description: whatever starts at the first step-like line must be made
// ONLY of lines this file writes. Returns the problem, or undefined.
export function descriptionProblem(description: string, category: unknown): string | undefined {
  const { text, block } = splitDescription(description);
  if (!block) return description.length > MAX_FREE_TEXT ? "description must be text of at most 1000 characters" : undefined;
  if (category !== "WORKOUT") return "a NOTE cannot carry workout steps (only a WORKOUT can)";
  if (text.length > MAX_FREE_TEXT) return "the plain-text part of the description must be at most 1000 characters";
  if (description.length > MAX_DESCRIPTION_WITH_STEPS) return `description with steps must be at most ${MAX_DESCRIPTION_WITH_STEPS} characters`;
  const odd = block.split("\n").find((l) => l.trim() !== "" && !WRITTEN_STEP.test(l) && !WRITTEN_REPEAT.test(l));
  return odd === undefined ? undefined : `the description holds a line that is not a workout step the Worker writes ("${odd.trim().slice(0, 40)}"); steps must be given as data`;
}

// Did intervals.icu parse the description into steps? (workout_doc present and with at least one step)
export function isStructured(workoutDoc: unknown): boolean {
  const steps = (workoutDoc as any)?.steps;
  return Array.isArray(steps) && steps.length > 0;
}
