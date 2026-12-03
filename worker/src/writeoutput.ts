// The output schema shared by every write tool (and undo_last_write). The MCP SDK rejects a tool result whose
// structuredContent does not match this, so a new top-level field in a write result must be added here too
// (the table-driven check in test/contract.test.ts fails otherwise).
//
// All write tools answer in one family of shapes: a dry run, a real write, "nothing to change" and an undo each
// carry a different subset of these fields, so everything except `dry_run` and `summary` is optional.
import { z } from "zod";

// The types are deliberately loose: the SDK checks the result AFTER the write has happened, so a too-tight type would turn a
// successful write into an error reply (and invite a retry). The strict field NAME check in the contract test is what matters.
// Every field below may be missing or null, and text may also be a number (ids).
const flag = (d: string) => z.boolean().nullish().describe(d);
const text = (d: string) => z.union([z.string(), z.number()]).nullish().describe(d);
const obj = (d: string) => z.record(z.string(), z.unknown()).nullish().describe(d);
const list = (d: string) => z.array(z.unknown()).nullish().describe(d);
const any = (d: string) => z.unknown().optional().describe(d);

export const writeOutput = {
  dry_run: z.boolean().describe("true = nothing was written"),
  summary: z.string().describe("One line to tell the athlete what happened (or would happen)"),
  undoable: flag("true = undo_last_write can reverse this write"),
  nothing_to_change: flag("true = the values already match, nothing was written"),
  no_change: flag("Same as nothing_to_change"),
  nothing_to_undo: flag("undo_last_write only: no recent write to undo"),
  tier: text("The confirmation tier of the tool (tell or confirm)"),
  request: obj("The request that would be sent to intervals.icu (dry run), method, path and body"),
  requests: list("Every request that would be sent (several sessions or undo steps)"),
  warning: text("A caution to pass on to the athlete"),
  warnings: list("Cautions to pass on to the athlete"),
  verification_failed: flag("true = the value could not be read back after the write, so it is unchecked"),
  not_applied: list("Fields intervals.icu did not keep after the write"),
  unexpected_changes: list("Fields that moved although they were not sent"),
  undoing: obj("undo_last_write only: which earlier write is being reversed"),
  skipped_non_undoable: list("undo_last_write only: newer writes that cannot be undone (notes) and were skipped"),

  // update_threshold_settings
  sport: text("Sport the thresholds belong to"),
  also_covers: list("Other sport types the same settings record covers"),
  before: any("The values before the change"),
  after: any("The values after the change"),
  sent: any("What was sent to intervals.icu"),
  unchanged_fields: list("Requested fields whose value already matched"),
  reminder: text("Reminder that other apps keep their own numbers"),
  recalc_hr_zones: flag("true = intervals.icu recalculates the HR zones"),

  // calendar, planned sessions
  event: obj("The calendar entry as written"),
  key: text("The gman- key of the entry"),
  new_key: text("The key after a move"),
  event_id: any("intervals.icu id of the entry"),
  event_ids: list("Key and id of every session written"),
  replaces_existing: flag("true = an entry with this key already existed and is updated"),
  previous_version: obj("The entry as it was before"),
  restored_previous_version: flag("Undo: true = the earlier version was put back, false = the entry was removed"),
  found_by: text("Undo: how the entry was found (event id or key)"),
  week: text("ISO week label"),
  week_start: text("Monday of the week, YYYY-MM-DD"),
  week_end: text("Sunday of the week, YYYY-MM-DD"),
  first_write_of_week: flag("true = no session from this connector exists in that week yet"),
  is_update: flag("true = the week already has sessions from this connector"),
  will_create: list("Sessions that would be added"),
  will_update: list("Sessions that would change, with the exact changes"),
  unchanged: list("Sessions already as asked"),
  left_untouched: list("Sessions in the week that this request leaves alone"),
  calendar_only: any("Workouts without steps (calendar-only, not sent to Zwift or Garmin)"),
  calendar_only_note: text("Explains calendar_only"),
  note: text("Extra note about the result"),
  structured: flag("true = intervals.icu turned the steps into a structured workout"),
  sessions_structured: any("Per session: did the steps become a structured workout"),
  push_errors: list("Sessions that may not sync to Zwift or Garmin"),
  changes: list("Field-by-field changes to a session"),
  removing: obj("The session about to be removed"),
  already_gone: list("Undo: sessions already gone from the calendar"),

  // activity notes and feedback
  activity_id: text("intervals.icu activity id"),
  activity_name: text("Name of the activity"),
  content: text("The note text"),
  message_id: any("Id of the posted note"),
  previous: any("Values before the change"),
  added_tags: list("Tags this write adds"),
  removed_tags: list("Undo: tags removed again"),

  // wellness
  date: text("Wellness day, YYYY-MM-DD"),
  previous_words: obj("previous, with the words"),
  new: any("The values written"),
  new_words: obj("new, with the words"),
  added_comment: text("The comment line that was appended"),
  restored: obj("Undo: the values put back"),
  raw_today: obj("Today's raw stored subjective values, for calibration"),
  raw_today_unavailable: flag("true = today's record could not be read"),
  scale: obj("How the wellness words map to numbers"),
};
