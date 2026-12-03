// WRITE TOOLS (issue #54): update_threshold_settings (#15), add_calendar_event (#55, calendarwrite.ts), add_activity_note and set_activity_feedback (#63, notewrite.ts),
// write_week_plan, update_planned_session and remove_planned_session (#56, planwrite.ts), set_wellness_notes (#64, wellnesswrite.ts) and undo_last_write.
// Everything that changes intervals.icu goes through guardedWrite() in writes.ts. Nothing here talks to
// intervals.icu with a non-GET request directly.
//
// These tools are only REGISTERED when their group is listed in WRITE_GROUPS (see registerWriteTools).
// WRITE_GROUPS ships empty, so in production no write tool exists until the owner approves a one-line PR.
//
// ---------------------------------------------------------------------------------------------
// ASSUMPTIONS TABLE (to confirm on the first supervised write)
//   - PUT sport-settings/{type} changes ONLY the fields we send. The OpenAPI spec does not say (the wellness PUT
//     does say so; this one does not). So we send only the changed allowed fields, then GET the record again and
//     compare every OTHER top-level field with the copy from before. Anything that differs comes back as
//     `unexpected_changes`. Zones (hr_zones) may change legitimately when recalcHrZones is true and are not reported.
//     The FULL before-record is kept in the undo log so a person can repair it by hand.
//   - PUT sport-settings/Ride (a single type) finds the record whose `types` list contains that type. If one record
//     covers Ride and VirtualRide, a change made "for Ride" also changes VirtualRide. The response lists `also_covers`.
//   - `recalcHrZones` is a required query parameter (spec). true only when lthr or max_hr changes.
//   - Field names ftp, indoor_ftp, lthr, max_hr are from the SportSettings schema (SPORT_SETTINGS_FIELDS in settings.ts).
//   - Indoor FTP may be absent or 0 when never set: then we refuse to guess a +/-15% range (set it by hand once).
// ---------------------------------------------------------------------------------------------
import { z } from "zod";
import { IntervalsError, type FetchFn } from "./intervals";
import { addCalendarEventTool, calendarEventInput, undoCalendarEvent } from "./calendarwrite";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { ZodRawShape } from "zod";
import {
  removePlannedInput, removePlannedSessionTool, undoPlan, updatePlannedInput, updatePlannedSessionTool, weekPlanInput, writeWeekPlanTool,
} from "./planwrite";
import { addActivityNoteTool, feedbackInput, noteInput, setActivityFeedbackTool, undoActivityFeedback } from "./notewrite";
import { setWellnessNotesTool, undoWellness, wellnessInput } from "./wellnesswrite";
import { writeOutput } from "./writeoutput";
import { getSportSettings, SPORT_SETTINGS_FIELDS } from "./settings";
import {
  ALLOWED_WRITES, SPORT_SETTINGS_WRITE_FIELDS, THRESHOLD_SPORTS, WRITE_GROUP_NAMES, WriteRefused,
  asResult, checkWrite, describeRequest, enabledGroups, guardedWrite, dropUndo, keepUnknownWrite, listUndo, markUndone, newUndoKey, provedNotWritten, putUndo, undoLogOf,
  type Tier, type UndoEntry, type WriteEnv, type WriteGroup, type WriteRequest,
} from "./writes";

// The largest change accepted in one step, as a fraction of the current value (a bigger one is probably a typo).
export const MAX_CHANGE = 0.15;

const UNITS: Record<string, string> = { ftp: "W", indoor_ftp: "W", lthr: "bpm", max_hr: "bpm" };
type Field = (typeof SPORT_SETTINGS_WRITE_FIELDS)[number];

const REMINDER =
  "Zwift, Garmin and Strava keep their own FTP/threshold numbers: the athlete must update them by hand. This only changed intervals.icu.";

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// Deep equality for JSON values.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object), kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => same((a as any)[k], (b as any)[k]));
}

// The four threshold fields of a record (only those present).
const thresholdView = (rec: any, fields: readonly string[] = SPORT_SETTINGS_WRITE_FIELDS) => {
  const out: Record<string, number> = {};
  for (const f of fields) { const v = num(rec?.[f]); if (v !== undefined) out[f] = v; }
  return out;
};

const describeChanges = (before: Record<string, any>, after: Record<string, any>, fields: string[]) =>
  fields.map((f) => `${f} ${before[f] ?? "unset"}→${after[f]} ${UNITS[f] ?? ""}`.trim()).join(", ");

// Read the sport-settings and find the record covering a sport.
async function readRecord(env: WriteEnv, sport: string, fetchFn?: FetchFn, id?: unknown) {
  const list = await getSportSettings(env, fetchFn);
  if (!list) return undefined;
  return list.find((e) => (id !== undefined && e.id === id) || (id === undefined && e.types?.includes(sport)));
}

// ---------------------------------------------------------------------------------------------
// The shared "really write one sport-settings record" routine, used by update_threshold_settings and by undo.
// Order: log first (so a failed log means NO write) -> PUT through the guard -> re-read and compare.
// ---------------------------------------------------------------------------------------------
async function writeSportSettings(
  env: WriteEnv, fetchFn: FetchFn | undefined, now: Date,
  p: { tool: string; sport: string; beforeRecord: any; sent: Record<Field, number> | Record<string, number>; undoable: boolean;
       previous: Record<string, unknown>; undoneKey?: string },
) {
  undoLogOf(env); // refuses when the undo log is missing
  const recalc = "lthr" in p.sent || "max_hr" in p.sent;
  const req: WriteRequest = {
    method: "PUT",
    path: `athlete/${env.INTERVALS_ATHLETE_ID}/sport-settings/${p.sport}`,
    query: { recalcHrZones: recalc },
    body: p.sent,
  };
  const { path } = checkWrite(env, req); // all checks BEFORE touching the log
  const key = newUndoKey(now);
  const entry: UndoEntry = {
    tool: p.tool, time: now.toISOString(), group: "thresholds",
    endpoint: { method: "PUT", path, query: req.query },
    previous: p.previous, new: p.sent, before_record: p.beforeRecord, undoable: p.undoable,
  };
  await putUndo(env, key, entry);
  try {
    await guardedWrite(env, req, fetchFn);
  } catch (err) {
    if (!provedNotWritten(err)) return keepUnknownWrite(env, key, entry, `the ${p.sport} threshold settings update`, err);
    await dropUndo(env, key);
    if (err instanceof IntervalsError) throw new Error(`intervals.icu refused the update (${err.statusText}); nothing was changed`);
    throw err;
  }
  // Re-read and compare. Zones may legitimately move when recalcHrZones is true.
  const afterRec = await readRecord(env, p.sport, fetchFn, p.beforeRecord?.id);
  const expectedMoves = new Set<string>([...Object.keys(p.sent), "updated", ...(recalc ? [SPORT_SETTINGS_FIELDS.hrZones] : [])]);
  const unexpected: { field: string; before?: unknown; after?: unknown }[] = [];
  if (!afterRec) {
    return { afterRec: undefined, unexpected, verification_failed: true, key };
  }
  for (const f of Object.keys(p.sent)) {
    if (afterRec[f] !== (p.sent as any)[f]) unexpected.push({ field: f, before: (p.sent as any)[f], after: afterRec[f] }); // sent value did not stick
  }
  const fields = new Set([...Object.keys(p.beforeRecord ?? {}), ...Object.keys(afterRec)]);
  for (const f of fields) {
    if (expectedMoves.has(f)) continue;
    if (!same(p.beforeRecord?.[f], afterRec[f])) unexpected.push({ field: f, before: p.beforeRecord?.[f], after: afterRec[f] });
  }
  return { afterRec, unexpected, verification_failed: false, key };
}

// ---------------------------------------------------------------------------------------------
// update_threshold_settings (#15)
// ---------------------------------------------------------------------------------------------
export const thresholdInput = {
  sport: z.enum(THRESHOLD_SPORTS).describe("Which sport's settings: Ride (outdoor), VirtualRide (Zwift) or Run"),
  ftp: z.number().int().positive().optional().describe("New (outdoor / default) FTP in watts"),
  indoor_ftp: z.number().int().positive().optional().describe("New indoor (Zwift / VirtualRide) FTP in watts"),
  lthr: z.number().int().positive().optional().describe("New lactate threshold heart rate in bpm"),
  max_hr: z.number().int().positive().optional().describe("New max heart rate in bpm"),
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would change, write nothing. Pass false only after the athlete has agreed."),
};

export async function updateThresholdTool(
  env: WriteEnv,
  args: { sport: (typeof THRESHOLD_SPORTS)[number]; ftp?: number; indoor_ftp?: number; lthr?: number; max_hr?: number; dry_run?: boolean },
  fetchFn?: FetchFn,
  now: Date = new Date(),
) {
  const dryRun = args.dry_run !== false; // anything but an explicit false is a dry run
  const record = await readRecord(env, args.sport, fetchFn);
  if (!record) throw new Error(`Could not read the current ${args.sport} settings from intervals.icu, so nothing was changed.`);
  const before = thresholdView(record);

  // Work out what really changes, and apply the +/-15% guard to each field.
  const sent: Record<string, number> = {};
  const unchanged: string[] = [];
  for (const f of SPORT_SETTINGS_WRITE_FIELDS) {
    const want = args[f];
    if (want === undefined) continue;
    const cur = before[f];
    if (cur === undefined || cur <= 0) {
      throw new WriteRefused(`Refused: ${f} has no current value to compare with, so the ±15% safety check cannot run. Set it once by hand in intervals.icu.`);
    }
    if (want === cur) { unchanged.push(f); continue; }
    const change = Math.abs(want - cur) / cur;
    if (change > MAX_CHANGE) {
      throw new WriteRefused(
        `Refused: ${f} ${cur}→${want} is a ${(change * 100).toFixed(1)}% change; the limit is ±${MAX_CHANGE * 100}% in one step (probably a typo). Nothing was written.`,
      );
    }
    sent[f] = want;
  }
  // Sanity: threshold HR cannot be above max HR.
  const finalLthr = sent.lthr ?? before.lthr, finalMax = sent.max_hr ?? before.max_hr;
  if (finalLthr !== undefined && finalMax !== undefined && finalLthr > finalMax) {
    throw new WriteRefused(`Refused: lthr ${finalLthr} would be above max_hr ${finalMax}. Nothing was written.`);
  }
  const changed = Object.keys(sent);
  const after = { ...before, ...sent };
  const base = {
    sport: args.sport,
    also_covers: (record.types as string[]).filter((t) => t !== args.sport),
    before, after, sent, unchanged_fields: unchanged, reminder: REMINDER,
  };
  if (changed.length === 0) {
    return asResult({ ...base, dry_run: dryRun, undoable: true, nothing_to_change: true, no_change: true,
      summary: `${args.sport}: no change needed, the values already match (nothing written)` });
  }
  const recalc = "lthr" in sent || "max_hr" in sent;
  const req: WriteRequest = {
    method: "PUT", path: `athlete/${env.INTERVALS_ATHLETE_ID}/sport-settings/${args.sport}`, query: { recalcHrZones: recalc }, body: sent,
  };
  const { path } = checkWrite(env, req); // the same checks a real write must pass
  const line = `${args.sport}: ${describeChanges(before, after, changed)}`;

  if (dryRun) {
    return asResult({ ...base, dry_run: true, undoable: true, recalc_hr_zones: recalc, request: describeRequest(req, path),
      summary: `${line} (dry run, nothing written)` });
  }
  const previous = Object.fromEntries(changed.map((f) => [f, (before as any)[f]]));
  const r = await writeSportSettings(env, fetchFn, now, { tool: "update_threshold_settings", sport: args.sport, beforeRecord: record, sent, undoable: true, previous });
  return asResult({
    ...base, after: r.afterRec ? thresholdView(r.afterRec) : after, dry_run: false, undoable: true, recalc_hr_zones: recalc,
    unexpected_changes: r.unexpected,
    ...(r.verification_failed ? { verification_failed: true } : {}),
    summary: `${line} (written${r.unexpected.length ? `; CHECK: ${r.unexpected.length} unexpected change(s)` : ""})`,
  });
}

// ---------------------------------------------------------------------------------------------
// undo_last_write
// ---------------------------------------------------------------------------------------------
export const undoInput = {
  dry_run: z.boolean().optional().describe("Default TRUE: only show what would be restored. Pass false only after the athlete has agreed."),
};

type Undoer = (env: WriteEnv, entry: UndoEntry, dryRun: boolean, fetchFn?: FetchFn, now?: Date) => Promise<{ markUndone: boolean; data: Record<string, unknown> }>;
const UNDOERS: Record<string, Undoer> = {
  set_activity_feedback: undoActivityFeedback,
  set_wellness_notes: undoWellness,
  add_calendar_event: undoCalendarEvent,
  write_week_plan: undoPlan,
  update_planned_session: undoPlan,
  remove_planned_session: undoPlan,
};

export async function undoLastWriteTool(env: WriteEnv, args: { dry_run?: boolean }, fetchFn?: FetchFn, now: Date = new Date()) {
  const dryRun = args.dry_run !== false;
  undoLogOf(env); // refuses when the undo log is missing
  // Walk back from the newest write, ignoring undos and writes already undone. A write that cannot be undone
  // (an activity note) is skipped, and the newest undoable one is undone instead.
  const skipped: UndoEntry[] = [];
  let logged: Awaited<ReturnType<typeof listUndo>>[number] | undefined;
  for (const e of await listUndo(env)) {
    if (e.entry.tool === "undo_last_write" || e.entry.undone_at) continue;
    if (e.entry.undoable) { logged = e; break; }
    skipped.push(e.entry);
  }
  const skippedList = skipped.map((s) => `${s.tool} (${s.time})`);
  const skippedNote = skipped.length ? ` Skipped ${skipped.length} write(s) that cannot be undone: ${skippedList.join(", ")}.` : "";
  const withSkipped = (data: Record<string, unknown>): Record<string, unknown> =>
    skipped.length ? { ...data, skipped_non_undoable: skipped.map((s) => ({ tool: s.tool, time: s.time })), summary: `${data.summary}${skippedNote}` } : data;
  if (!logged) return asResult(withSkipped({ dry_run: dryRun, nothing_to_undo: true, summary: "No recent write to undo (the log keeps 30 days)." }));
  const { key, entry } = logged;
  // Each of these kinds of write has its own undo (activity feedback, calendar entries, weekly plan).
  const undoer = UNDOERS[entry.tool];
  if (undoer) {
    const r = await undoer(env, entry, dryRun, fetchFn, now);
    if (r.markUndone) {
      await markUndone(env, key, entry, now);
    }
    return asResult(withSkipped(r.data));
  }
  const m = ALLOWED_WRITES.find((a) => a.name.startsWith("sport-settings"))!.path.exec(entry.endpoint.path);
  if (!m) throw new WriteRefused("Undo of this kind of write is not supported yet.");
  const sport = m[2];

  const record = await readRecord(env, sport, fetchFn, (entry.before_record as any)?.id);
  if (!record) throw new Error("Could not read the current settings from intervals.icu, so nothing was changed.");
  // Refuse if someone changed these fields since (we would overwrite a newer decision).
  const drifted = Object.keys(entry.new).filter((f) => record[f] !== entry.new[f]);
  if (drifted.length > 0) {
    throw new WriteRefused(
      `Refused: ${drifted.map((f) => `${f} is now ${record[f]} (the write set ${entry.new[f]})`).join("; ")}. It was changed again since, so undo would overwrite that. Fix it by hand in intervals.icu.`,
    );
  }
  const restore = entry.previous as Record<string, number>;
  const before = thresholdView(record);
  const after = { ...before, ...restore };
  const fields = Object.keys(restore);
  const line = `Undo ${sport}: ${describeChanges(before, after, fields)}`;
  const recalc = "lthr" in restore || "max_hr" in restore;
  const req: WriteRequest = { method: "PUT", path: entry.endpoint.path, query: { recalcHrZones: recalc }, body: restore };
  const { path } = checkWrite(env, req);
  const base = { undoing: { tool: entry.tool, time: entry.time }, sport, before, after, sent: restore, reminder: REMINDER };
  if (dryRun) {
    return asResult(withSkipped({ ...base, dry_run: true, undoable: false, recalc_hr_zones: recalc, request: describeRequest(req, path),
      summary: `${line} (dry run, nothing written)` }));
  }
  const r = await writeSportSettings(env, fetchFn, now, {
    tool: "undo_last_write", sport, beforeRecord: record, sent: restore, undoable: false, previous: Object.fromEntries(fields.map((f) => [f, record[f]])),
  });
  // Mark the original as undone, so the next undo goes one step further back.
  await markUndone(env, key, entry, now);
  return asResult(withSkipped({
    ...base, after: r.afterRec ? thresholdView(r.afterRec) : after, dry_run: false, undoable: false, recalc_hr_zones: recalc,
    unexpected_changes: r.unexpected, ...(r.verification_failed ? { verification_failed: true } : {}),
    summary: `${line} (written)`,
  }));
}

// ---------------------------------------------------------------------------------------------
// REGISTRATION. The tool list, each with its group(s) and tier. A tool is registered only if a group is listed.
// ---------------------------------------------------------------------------------------------
interface WriteToolDef {
  name: string;
  groups: readonly WriteGroup[]; // registered if ANY of these is enabled
  tier: Tier;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  // false for a tool that repeats its effect when called twice (e.g. posting a note). Default true.
  idempotent?: boolean;
  run: (env: WriteEnv, args: any, fetchFn?: FetchFn) => Promise<ReturnType<typeof asResult>>;
}

export const WRITE_TOOLS: WriteToolDef[] = [
  {
    name: "update_threshold_settings",
    groups: ["thresholds"],
    tier: "confirm",
    description:
      "CHANGES the athlete's intervals.icu threshold settings after a test: ftp (outdoor), indoor_ftp, lthr and max_hr for ONE sport (Ride, VirtualRide or Run). " +
      "TIER: confirm. ALWAYS call with dry_run: true first (that is the default), show the athlete the before and after values from `summary`, " +
      "and call with dry_run: false ONLY after the athlete has explicitly agreed. Never skip the dry run. " +
      "Changes of more than ±15% from the current value are refused as a likely typo, and there is no override. " +
      "Heart-rate zones are recalculated only when lthr or max_hr changes. Only these four fields can be written; nothing else in the settings is touched. " +
      "The result has before, after, sent, summary, and unexpected_changes (any other setting that moved: tell the athlete if this is not empty). " +
      "It can be undone with undo_last_write. After a real write, remind the athlete that Zwift, Garmin and Strava FTP must be updated by hand: this tool only changes intervals.icu.",
    inputSchema: thresholdInput,
    run: (env, args, f) => updateThresholdTool(env, args, f),
  },
  {
    name: "add_calendar_event",
    groups: ["calendar"],
    tier: "tell",
    description:
      "ADDS one entry to the athlete's intervals.icu calendar: SICK, INJURED, HOLIDAY, NOTE, or a race (RACE_A, RACE_B, RACE_C), with a start_date, an optional end_date (YYYY-MM-DD) and a name. " +
      "end_date is the athlete's LAST day, INCLUSIVE (\"18 to 20 Sep\" = start_date 2026-09-18, end_date 2026-09-20); the tool converts it, because intervals.icu's own end_date_local is exclusive (get_calendar shows last_day for the real last day). " +
      "RACES NEED A SPORT TYPE: pass `type` (Ride, VirtualRide, GravelRide, MountainBikeRide, Run, VirtualRun or TrailRun), e.g. Zwift Racing League -> VirtualRide, an Audax or sportive -> Ride; without it intervals.icu rejected races (422), so the tool refuses a race with no type before sending anything. type is optional for SICK, INJURED, HOLIDAY and NOTE. " +
      "Nothing else is accepted: never WORKOUT or PLAN, and this tool cannot edit or delete anything. " +
      "TIER: tell. Use it when the athlete tells you about an illness, injury, holiday or race, or asks you to note something on the calendar. " +
      "dry_run defaults to TRUE (shows the entry and writes nothing): when the athlete's intent is clear, call it once with dry_run: false and then TELL them in ONE line what you added and that it can be undone, " +
      "e.g. \"Added SICK 2 to 6 Nov (can be undone).\" Check get_calendar first so you do not add something that is already there. " +
      "The entry is stamped as ours (external_id starting gman-, shown as `key` in get_calendar, plus the tag g-man; intervals.icu assigns its own uid, which is never used), so asking for the same entry twice finds the first one and updates it instead of duplicating it. If the stored entry already matches what you asked for, nothing is sent or logged and the result says no_change: true (tell the athlete it was already on the calendar; there is nothing to undo). The result gives event_id and key. " +
      "If intervals.icu refuses, the error carries its own explanation (e.g. status 422: <reason>); pass that on to the athlete. Undo with undo_last_write (it finds the entry by the event id it logged, or by its key, and removes it, or restores the previous version if this updated an existing one). get_calendar shows the new entry straight away.",
    inputSchema: calendarEventInput,
    run: (env, args, f) => addCalendarEventTool(env, args, f),
  },
  {
    name: "add_activity_note",
    groups: ["notes"],
    tier: "tell",
    idempotent: false, // every call posts another comment
    description:
      "POSTS one comment (note) on one of the athlete's activities in intervals.icu, e.g. a short debrief after a race or key session. " +
      "TIER: tell. Call it ONCE with dry_run: false when the athlete has asked for a note or agreed the wording, then TELL them what you wrote. " +
      "dry_run defaults to TRUE (shows the note and writes nothing). " +
      "A NOTE CANNOT BE UNDONE: intervals.icu has no way to delete an activity comment, and undo_last_write cannot remove it. " +
      "After writing one, ALWAYS tell the athlete it can't be undone; if it has a mistake, correct it with a follow-up note. Never post the same note twice. " +
      "TRAINING CONTENT ONLY: tactics, numbers, lessons. NO health, family or work details, because anyone who can see the activity may see its comments. " +
      "Anything personal belongs in the private wellness comments, not here. Needs the activity id (from get_activity or list_activities), not \"latest\".",
    inputSchema: noteInput,
    run: (env, args, f) => addActivityNoteTool(env, args, f),
  },
  {
    name: "set_activity_feedback",
    groups: ["notes"],
    tier: "tell",
    description:
      "SETS the athlete's own feedback on one activity: rpe (rate of perceived exertion, whole number 1 = very easy to 10 = maximal), feel (one WORD: strong, good, normal, poor or weak, exactly as Intervals.icu shows it) and/or add_tags (tags to ADD). " +
      "Scales confirmed against the athlete's own entry (2 Dec 2026): feel is stored as 1 = strong ... 5 = weak, so a LOW stored number is GOOD; always pass the word, never a number. Use the athlete's own words about how it felt; do not guess a feel they did not give. " +
      "TIER: tell. Only write what the athlete has told you. dry_run defaults to TRUE (shows the change and writes nothing); call with dry_run: false, then TELL the athlete in one line what you set and that it can be undone. " +
      "Tags are read, the new ones added and the merged list written back: existing tags are never removed or replaced. Only icu_rpe, feel and tags can be written, nothing else. " +
      "The result gives the previous RPE, feel and tags. Undo with undo_last_write: it restores RPE and feel and removes only the tags this write added. " +
      "NOT POSSIBLE on Strava-imported activities (the API refuses them): check can_edit_feedback in get_activity / list_activities first; if it is false do not try, and say so. If intervals.icu still refuses, report it and do not retry.",
    inputSchema: feedbackInput,
    run: (env, args, f) => setActivityFeedbackTool(env, args, f),
  },
  {
    name: "write_week_plan",
    groups: ["plan"],
    tier: "confirm",
    description:
      "WRITES the athlete's training plan for the CURRENT week (Monday to Sunday, Europe/London) onto their intervals.icu calendar in one call. Any date outside the current week is refused, and no other week can be planned. " +
      "Each session has a date, a kind, a name, and for anchors a type (Ride, VirtualRide, Run or WeightTraining) with optional duration_minutes and indoor, plus an optional plain-text description (NOT Intervals workout syntax: a line starting with - or like 3x is refused). " +
      "STEPS: for ANY session meant to reach Zwift or Garmin, give `steps` (anchors only) as DATA, never as text syntax: a list of {minutes, pct_ftp, pct_ftp_to? (ramp), cadence?, label?} and repeats {repeat, steps:[...]}. " +
      "The Worker writes the Intervals workout text and sets the session length from the steps (do not also give duration_minutes unless it matches). Limits: minutes 1-240 (whole or .5), pct_ftp 40-150, cadence 50-130, label plain words max 40, repeat 2-20 with 1-10 steps and no nesting, at most 20 items and 360 minutes. " +
      "Example: {date, kind: \"anchor\", name: \"Z2 endurance\", type: \"VirtualRide\", steps: [{minutes:10,pct_ftp:55,label:\"Warmup\"},{minutes:30,pct_ftp:65},{minutes:5,pct_ftp:50,label:\"Cooldown\"}]}. " +
      "A WORKOUT WITHOUT steps is calendar-only: it will NOT appear on Zwift or Garmin (the result lists it in calendar_only), so tell the athlete. A bonus (NOTE) cannot have steps. " +
      "After a real write the result gives `structured` (true if intervals.icu turned the steps into a structured workout); if it is false, or the summary warns, tell the athlete that session will not reach their devices. " +
      "kind anchor = a session that must happen (written as a WORKOUT, which syncs to devices); kind bonus = optional (written as a NOTE, which does not). " +
      "TIER: confirm. The FIRST write of each week's plan: call with dry_run: true (the default), show the athlete the sessions from `will_create` and `summary`, and call with dry_run: false ONLY after they say yes. Never skip the dry run. " +
      "If the week already has sessions from this connector the result says is_update: true and lists will_update with the exact changes: treat it as an update, show those changes and get a yes before writing. Sessions already planned but missing from the request are LEFT ALONE (see left_untouched); remove one with remove_planned_session. " +
      "Check get_calendar and get_weekly_summary (planned) first so you do not plan what is already there. Every session gets a key gman-<ISO week>-<day>-<slug> (e.g. gman-2026W49-thu-ftp-test, sent as its external_id) and the tag g-man, so writing the same plan again finds the sessions by key and updates them instead of duplicating them (intervals.icu assigns its own uid, which is never used). " +
      "Undo with undo_last_write (it removes the sessions this write added and restores the ones it changed). If the result has push_errors, tell the athlete: that session may not sync to Zwift or Garmin. Events the athlete made or that Zwift synced are never touched.",
    inputSchema: weekPlanInput,
    run: (env, args, f) => writeWeekPlanTool(env, args, f),
  },
  {
    name: "update_planned_session",
    groups: ["plan"],
    tier: "tell",
    description:
      "CHANGES ONE planned session of the current week that this connector wrote (its key starts gman- and it has the g-man tag): move it to another day of this week, rename it, or change its description, steps (replaces the session's steps; same data shape as in write_week_plan, never text syntax), type, duration_minutes or indoor flag. Changing only the description keeps the steps. " +
      "Steps are how a session reaches Zwift or Garmin; a WORKOUT without steps is calendar-only (tell the athlete). The result gives `structured` after a real write (false means it will not reach the devices: tell the athlete). " +
      "Anything else on the calendar (the athlete's own entries, Zwift-synced events) is refused, and so is a date outside the current week. " +
      "TIER: tell. When the athlete asks to move or change a session (for example they are skipping a day), call once with dry_run: false and then TELL them in ONE line what changed and that it can be undone, " +
      "e.g. \"Moved Thursday's FTP test to Friday (can be undone).\" dry_run defaults to TRUE (shows the change and writes nothing). Pass `key`: the `gman-...` text shown as `key` / `external_id` in get_weekly_summary (planned.sessions) or get_calendar (not the uid). " +
      "A move changes the day in the key (the result gives new_key). Undo with undo_last_write.",
    inputSchema: updatePlannedInput,
    run: (env, args, f) => updatePlannedSessionTool(env, args, f),
  },
  {
    name: "remove_planned_session",
    groups: ["plan"],
    tier: "tell",
    description:
      "REMOVES ONE planned session of the current week that this connector wrote (its key starts gman- and it has the g-man tag; pass it as `key`, the `gman-...` text shown as `key` / `external_id`), for example one the athlete says they are skipping. " +
      "Never removes anything else, and there is no way to remove a range. " +
      "TIER: tell. Call once with dry_run: false when the athlete has said the session is off, then TELL them in ONE line what you removed and that it can be undone. dry_run defaults to TRUE (shows what would be removed and writes nothing). " +
      "Undo with undo_last_write (it puts the session back).",
    inputSchema: removePlannedInput,
    run: (env, args, f) => removePlannedSessionTool(env, args, f),
  },
  {
    name: "set_wellness_notes",
    groups: ["wellness"],
    tier: "tell",
    description:
      "LOGS how the athlete says they feel on one day in their PRIVATE intervals.icu wellness record: soreness, fatigue, stress, mood, motivation, injury (each as a WORD) and/or a comment, for `date` (today or up to 7 days back, never the future). " +
      "Only these seven fields can be written. Device data (weight, resting HR, HRV, sleep, steps, SpO2 and so on) belongs to the athlete's devices and is refused. " +
      "WORDS, not numbers, exactly as the Intervals.icu wellness screen shows them (best first): soreness, fatigue and stress take low / avg / high / extreme; mood takes great / good / ok / grumpy; motivation takes extreme / high / avg / low; injury takes none / niggle / poor / injured. Use the athlete's own wording to pick the nearest word. " +
      "The words are stored as 1 to 4 and 1 is ALWAYS the best option (calibrated 2 Dec 2026), so a LOW stored number is GOOD, including motivation (1 = extreme motivation). Talk in the words, not the numbers. " +
      "TIER: tell. Only write what the athlete has told you. dry_run defaults to TRUE (shows the change and writes nothing; it also returns raw_today, today's raw stored numbers, for calibration). " +
      "Call with dry_run: false, then TELL the athlete in ONE line what you logged and that it can be undone, using `summary`, e.g. \"Logged soreness: avg, comment added (can be undone).\" " +
      "COMMENTS ARE PRIVATE, so this is where personal context belongs (illness, family, work stress, sleep worries), NOT in activity notes, which other people may see. " +
      "A comment is APPENDED as a new line prefixed [Claude <d Mon>] (e.g. [Claude 2 Dec]); existing comments are never replaced. Keep it short and factual. " +
      "The result gives previous and new values (with words). Undo with undo_last_write: it restores the previous values and the exact previous comment text, and refuses if the day was changed again since.",
    inputSchema: wellnessInput,
    run: (env, args, f) => setWellnessNotesTool(env, args, f),
  },
  {
    name: "undo_last_write",
    groups: WRITE_GROUP_NAMES,
    tier: "confirm",
    description:
      "Reverses the most recent undoable write made by the write tools (within 30 days), restoring the previous values. " +
      "Writes that cannot be undone (activity notes) are skipped and listed in skipped_non_undoable; tell the athlete which. " +
      "TIER: confirm. Call with dry_run: true first (the default), show the athlete what would be restored, and call with dry_run: false only after they agree. " +
      "Refuses if the same settings were changed again since.",
    inputSchema: undoInput,
    run: (env, args, f) => undoLastWriteTool(env, args, f),
  },
];

// The bit of McpServer we use (so tests can pass a fake).
export interface ToolRegistrar {
  registerTool(
    name: string,
    config: { description?: string; inputSchema?: ZodRawShape; outputSchema?: ZodRawShape; annotations?: ToolAnnotations; _meta?: Record<string, unknown> },
    cb: (args: any) => CallToolResult | Promise<CallToolResult>,
  ): unknown;
}

// Register the write tools whose group is switched on. With WRITE_GROUPS empty this registers NOTHING.
export function registerWriteTools(server: ToolRegistrar, env: WriteEnv, fetchFn?: FetchFn): string[] {
  const groups = enabledGroups(env);
  const registered: string[] = [];
  for (const t of WRITE_TOOLS) {
    if (!t.groups.some((g) => groups.has(g))) continue;
    server.registerTool(
      t.name,
      {
        description: t.description,
        inputSchema: t.inputSchema,
        outputSchema: writeOutput,
        // Not read-only. destructiveHint: these overwrite existing values. idempotentHint: same call, same result.
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: t.idempotent !== false, openWorldHint: true },
        _meta: { tier: t.tier },
      },
      (args: any) => t.run(env, args, fetchFn),
    );
    registered.push(t.name);
  }
  return registered;
}
