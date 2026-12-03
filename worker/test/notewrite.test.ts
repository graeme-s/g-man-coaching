// add_activity_note and set_activity_feedback (issue #63). Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { addActivityNoteTool, setActivityFeedbackTool } from "../src/notewrite";
import { canEditFeedback } from "../src/duplicates";
import { WriteRefused, checkWrite, guardedWrite, type WriteEnv } from "../src/writes";
import { registerWriteTools, undoLastWriteTool } from "../src/writetools";
import { activityTool, listActivitiesTool, snapshotTool } from "../src/tools";
import { fakeUndoLog } from "./fakeUndoLog";

const NOW = new Date("2026-12-03T09:00:00Z");

const fakeKv = fakeUndoLog;
const mkEnv = (groups: string, kv = fakeKv()): WriteEnv & { UNDO_LOG: any } =>
  ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups, UNDO_LOG: kv as any }) as any;

// A fake intervals.icu with activities, messages and the activity PUT.
function fakeApi(activities: any[], opts: { putStatus?: number; ignorePut?: boolean; msgStatus?: number } = {}) {
  const calls: { method: string; url: string; body?: any }[] = [];
  const messages: any[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const m = /\/activity\/([A-Za-z0-9]+)(\/messages)?$/.exec(url.split("?")[0]);
    if (method === "GET" && m && !m[2]) {
      const a = activities.find((x) => x.id === m[1]);
      return a ? new Response(JSON.stringify(a)) : new Response("no", { status: 404 });
    }
    if (method === "POST" && m?.[2]) {
      if (opts.msgStatus) return new Response("no", { status: opts.msgStatus });
      messages.push({ id: 900 + messages.length, ...body });
      return new Response(JSON.stringify(messages.at(-1)));
    }
    if (method === "PUT" && m && !m[2]) {
      if (opts.putStatus) return new Response("Strava activities cannot be updated", { status: opts.putStatus });
      const a = activities.find((x) => x.id === m[1])!;
      if (!opts.ignorePut) Object.assign(a, body);
      return new Response(JSON.stringify(a));
    }
    return new Response("?", { status: 400 });
  };
  return { fetchFn, calls, messages, activities, writes: () => calls.filter((c) => c.method !== "GET") };
}
const zwift = (over: any = {}) => ({ id: "i100", icu_athlete_id: "i0", name: "Race: Stage 3", type: "VirtualRide", source: "ZWIFT", start_date_local: "2026-12-02T18:00:00", icu_rpe: 6, feel: 3, tags: ["race", "zwift"], ...over });
const strava = () => zwift({ id: "i200", source: "STRAVA" });

describe("registration", () => {
  const names = (groups: string | undefined) => {
    const seen: string[] = [];
    registerWriteTools({ registerTool: (n) => void seen.push(n) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups });
    return seen;
  };
  it("with the group off no notes tool is registered", () => {
    for (const g of [undefined, "", "thresholds", "calendar", "plan,wellness", "note"]) {
      expect(names(g)).not.toContain("add_activity_note");
      expect(names(g)).not.toContain("set_activity_feedback");
    }
  });
  it("with notes on both are registered, tier tell, and the descriptions carry the safety wording", () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "notes" });
    expect(cfgs.add_activity_note._meta.tier).toBe("tell");
    expect(cfgs.set_activity_feedback._meta.tier).toBe("tell");
    expect(cfgs.add_activity_note.annotations.idempotentHint).toBe(false);
    const note = cfgs.add_activity_note.description as string;
    expect(note).toMatch(/CANNOT BE UNDONE/);
    expect(note).toMatch(/follow-up note/);
    expect(note).toMatch(/tactics, numbers, lessons/);
    expect(note).toMatch(/NO health, family or work details/);
    expect(note).toMatch(/anyone who can see the activity/);
    const fb = cfgs.set_activity_feedback.description as string;
    expect(fb).toMatch(/strong, good, normal, poor or weak/);
    expect(fb).toMatch(/LOW stored number is GOOD/);
    expect(fb).toMatch(/can_edit_feedback/);
    expect(fb).toMatch(/never removed/);
  });
  it("the real wrangler.toml enables the notes group (approved 2 Dec 2026, scale confirmed)", async () => {
    // @ts-ignore: vite's ?raw import gives the file text
    const toml: string = (await import("../wrangler.toml?raw")).default;
    const line = toml.match(/^WRITE_GROUPS = "(.*)"$/m);
    expect(line).not.toBeNull();
    expect(line![1].split(",").map((s) => s.trim())).toContain("notes");
  });
});

describe("feel as a word (scale confirmed live 2 Dec 2026: Good was stored as 2)", () => {
  it("maps strong..weak to 1..5, low is good", async () => {
    const { FEEL_WORDS, feelNumber, feelWord } = await import("../src/writes");
    expect(FEEL_WORDS.map(feelNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(feelNumber("good")).toBe(2);
    expect(feelWord(2)).toBe("good");
    expect(feelWord(0)).toBeUndefined();
    expect(feelWord(6)).toBeUndefined();
  });
  it("set_activity_feedback sends feel 2 for 'good' and says the words in its summary", async () => {
    const api = fakeApi([zwift()]); const env = mkEnv("notes");
    const out = (await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 9, feel: "good", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes().at(-1)!.body).toEqual({ icu_rpe: 9, feel: 2 });
    expect(out.summary).toMatch(/feel normal→good/);
  });
  it("refuses a word that is not on the screen", async () => {
    const api = fakeApi([zwift()]); const env = mkEnv("notes");
    await expect(setActivityFeedbackTool(env, { activity_id: "i100", feel: "great" as any, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/strong, good, normal, poor, weak/);
    expect(api.writes().length).toBe(0);
  });
});

describe("the guard (allowlists, ranges, bans)", () => {
  const env = mkEnv("thresholds,calendar,notes,plan,wellness");
  const put = (body: any, path = "activity/i100") => ({ method: "PUT" as const, path, body });
  it("activity PUT accepts only icu_rpe, feel and tags, and throws on anything else", () => {
    expect(() => checkWrite(env, put({ icu_rpe: 5, feel: 2, tags: ["a"] }))).not.toThrow();
    for (const field of ["name", "description", "icu_ftp", "type", "commute", "race", "icu_training_load", "weight", "hide_from_athlete", "id"]) {
      expect(() => checkWrite(env, put({ icu_rpe: 5, [field]: 1 }))).toThrow(/not allowed/);
    }
    expect(() => checkWrite(env, put({}))).toThrow(/empty/);
    expect(() => checkWrite(env, { ...put({ icu_rpe: 5 }), query: { x: 1 } })).toThrow(/query/);
  });
  it("validates ranges: RPE 1 to 10, feel 1 to 5, whole numbers, tags as short text", () => {
    for (const bad of [0, 11, 5.5, "5", -1]) expect(() => checkWrite(env, put({ icu_rpe: bad }))).toThrow(WriteRefused);
    for (const bad of [0, 6, 2.5, "3"]) expect(() => checkWrite(env, put({ feel: bad }))).toThrow(WriteRefused);
    for (const ok of [1, 10]) expect(() => checkWrite(env, put({ icu_rpe: ok }))).not.toThrow();
    for (const ok of [1, 5]) expect(() => checkWrite(env, put({ feel: ok }))).not.toThrow();
    expect(() => checkWrite(env, put({ tags: "race" }))).toThrow(/tags/);
    expect(() => checkWrite(env, put({ tags: [1] }))).toThrow(/tags/);
    expect(() => checkWrite(env, put({ tags: ["x".repeat(51)] }))).toThrow(/tags/);
  });
  it("messages accept only `content` (text), and only on a plain activity id", () => {
    const post = (body: any, path = "activity/i100/messages") => ({ method: "POST" as const, path, body });
    expect(() => checkWrite(env, post({ content: "Good ride" }))).not.toThrow();
    expect(() => checkWrite(env, post({ content: "x", to_athlete_id: "i9" }))).toThrow(/not allowed/);
    expect(() => checkWrite(env, post({ content: "x", chat_id: 1 }))).toThrow(/not allowed/);
    expect(() => checkWrite(env, post({ content: "" }))).toThrow(/content/);
    expect(() => checkWrite(env, post({ content: "x".repeat(2001) }))).toThrow(/content/);
    expect(() => checkWrite(env, post({ content: "x" }, "activity/i100/messages/5"))).toThrow(/allowlist/);
    expect(() => checkWrite(env, post({ content: "x" }, "activity/../messages"))).toThrow(WriteRefused);
  });
  it("the group must be on, and there is no delete, edit or PATCH for messages or activities", async () => {
    expect(() => checkWrite(mkEnv("calendar"), put({ icu_rpe: 5 }))).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("thresholds"), { method: "POST", path: "activity/i100/messages", body: { content: "x" } })).toThrow(/not enabled/);
    for (const req of [
      { method: "DELETE", path: "activity/i100" },
      { method: "DELETE", path: "activity/i100/messages/5" },
      { method: "PUT", path: "activity/i100/messages/5", body: { content: "x" } },
      { method: "PATCH", path: "activity/i100", body: { icu_rpe: 5 } },
      { method: "DELETE", path: "athlete/i0/events" },
      { method: "PUT", path: "athlete/i0/events/bulk-delete", body: [] },
    ] as any[]) {
      let sent = 0;
      await expect(guardedWrite(env, req, async () => { sent++; return new Response("{}"); })).rejects.toThrow(WriteRefused);
      expect(sent).toBe(0);
    }
  });
});

describe("add_activity_note", () => {
  it("dry run sends nothing but the read, and writes no KV", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    for (const dry_run of [undefined, true]) {
      const out = (await addActivityNoteTool(env, { activity_id: "i100", text: "Went out too hard.", dry_run }, api.fetchFn, NOW)).structuredContent as any;
      expect(out.dry_run).toBe(true);
      expect(out.undoable).toBe(false);
      expect(out.request).toEqual({ method: "POST", path: "/api/v1/activity/i100/messages", body: { content: "Went out too hard." } });
      expect(out.warning).toMatch(/cannot be undone/);
    }
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("a real note posts only {content}, logs undoable false, and says it cannot be undone", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    const out = (await addActivityNoteTool(env, { activity_id: "i100", text: "  Held 280 W for 20 min.  ", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "POST", url: "https://intervals.icu/api/v1/activity/i100/messages", body: { content: "Held 280 W for 20 min." } });
    expect(out.undoable).toBe(false);
    expect(out.summary).toMatch(/cannot be undone/);
    expect(kv.puts).toBe(1);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ tool: "add_activity_note", group: "notes", undoable: false });
    expect(JSON.stringify(out) + [...kv.store.values()].join()).not.toMatch(/secret-key|Basic /);
  });

  it("undo_last_write with only a note in the log undoes nothing and says the note was skipped", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await addActivityNoteTool(env, { activity_id: "i100", text: "Note.", dry_run: false }, api.fetchFn, NOW);
    for (const dry_run of [true, false]) {
      const out = (await undoLastWriteTool(env, { dry_run }, api.fetchFn, NOW)).structuredContent as any;
      expect(out.nothing_to_undo).toBe(true);
      expect(out.skipped_non_undoable).toMatchObject([{ tool: "add_activity_note" }]);
      expect(out.summary).toMatch(/Skipped 1 write\(s\) that cannot be undone: add_activity_note/);
    }
    expect(api.writes()).toHaveLength(1); // only the note itself
  });

  it("refuses an empty or over-long note, a bad id, a missing or foreign activity, a missing log, group off", async () => {
    const env = mkEnv("notes"), api = fakeApi([zwift(), zwift({ id: "i300", icu_athlete_id: "i9" })]);
    await expect(addActivityNoteTool(env, { activity_id: "i100", text: "  ", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/note must be/);
    await expect(addActivityNoteTool(env, { activity_id: "i100", text: "x".repeat(2001), dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/note must be/);
    await expect(addActivityNoteTool(env, { activity_id: "latest", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    await expect(addActivityNoteTool(env, { activity_id: "../x", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    await expect(addActivityNoteTool(env, { activity_id: "i999", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/Could not read/);
    await expect(addActivityNoteTool(env, { activity_id: "i300", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/does not belong/);
    await expect(addActivityNoteTool({ ...env, UNDO_LOG: undefined } as any, { activity_id: "i100", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log/);
    await expect(addActivityNoteTool(mkEnv(""), { activity_id: "i100", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(api.writes()).toEqual([]);
  });

  it("an API refusal is reported once, never retried, and removes its log entry", async () => {
    const kv = fakeKv(), api = fakeApi([zwift()], { msgStatus: 403 });
    await expect(addActivityNoteTool(mkEnv("notes", kv), { activity_id: "i100", text: "x", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/^intervals\.icu refused the note \(.*403.*\); nothing was written and it was not retried\.$/);
    expect(api.writes()).toHaveLength(1);
    expect(kv.store.size).toBe(0);
  });
});

describe("set_activity_feedback", () => {
  it("dry run returns the previous values and the merged tags, writes nothing", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    const out = (await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 8, add_tags: ["key-session"] }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.dry_run).toBe(true);
    expect(out.previous).toEqual({ icu_rpe: 6, feel: 3, tags: ["race", "zwift"] });
    expect(out.sent).toEqual({ icu_rpe: 8, tags: ["race", "zwift", "key-session"] });
    expect(out.request.body).toEqual({ icu_rpe: 8, tags: ["race", "zwift", "key-session"] });
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("a real write sends only changed allowed fields, merges tags (never replaces), returns previous, logs once", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    const out = (await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 8, feel: 3, add_tags: ["Race", "key-session", "key-session", " PB "], dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "PUT", url: "https://intervals.icu/api/v1/activity/i100" });
    // feel is already 3 -> not sent; "Race" already there (ignoring case) -> not added; duplicates collapse
    expect(api.writes()[0].body).toEqual({ icu_rpe: 8, tags: ["race", "zwift", "key-session", "PB"] });
    expect(out.previous).toEqual({ icu_rpe: 6, feel: 3, tags: ["race", "zwift"] });
    expect(out.added_tags).toEqual(["key-session", "PB"]);
    expect(out.not_applied).toEqual([]);
    expect(out.undoable).toBe(true);
    expect(kv.puts).toBe(1);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({
      tool: "set_activity_feedback", undoable: true, previous: { icu_rpe: 6, tags: ["race", "zwift"], added_tags: ["key-session", "PB"] }, new: { icu_rpe: 8 },
    });
  });

  it("tags only: existing tags are untouched and no rpe or feel is sent", async () => {
    const api = fakeApi([zwift({ tags: undefined })]);
    await setActivityFeedbackTool(mkEnv("notes"), { activity_id: "i100", add_tags: ["a"], dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()[0].body).toEqual({ tags: ["a"] });
  });

  it("nothing to change when the values already match (no write, no log)", async () => {
    const kv = fakeKv(), api = fakeApi([zwift()]);
    const out = (await setActivityFeedbackTool(mkEnv("notes", kv), { activity_id: "i100", rpe: 6, add_tags: ["zwift"], dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.nothing_to_change).toBe(true);
    expect(out.no_change).toBe(true);
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("validates input ranges and needs at least one field", async () => {
    const env = mkEnv("notes"), api = fakeApi([zwift()]);
    for (const rpe of [0, 11, 5.5]) await expect(setActivityFeedbackTool(env, { activity_id: "i100", rpe, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/rpe/);
    for (const feel of [0, 6, 1.5]) await expect(setActivityFeedbackTool(env, { activity_id: "i100", feel, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/feel/);
    await expect(setActivityFeedbackTool(env, { activity_id: "i100", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/at least one/);
    await expect(setActivityFeedbackTool(env, { activity_id: "i100", add_tags: [""], dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/add_tags/);
    expect(api.calls).toEqual([]);
  });

  it("refuses a Strava activity up front (dry run too), before any write or log", async () => {
    const kv = fakeKv(), api = fakeApi([strava()]);
    for (const dry_run of [true, false]) {
      await expect(setActivityFeedbackTool(mkEnv("notes", kv), { activity_id: "i200", rpe: 5, dry_run }, api.fetchFn, NOW)).rejects.toThrow(/imported from Strava/);
    }
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("an API refusal is reported once, never retried, and removes its log entry", async () => {
    const kv = fakeKv(), api = fakeApi([zwift()], { putStatus: 422 });
    await expect(setActivityFeedbackTool(mkEnv("notes", kv), { activity_id: "i100", rpe: 8, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/^intervals\.icu refused the update \(.*422.*\); nothing was changed and it was not retried\.$/);
    expect(api.writes()).toHaveLength(1);
    expect(kv.store.size).toBe(0);
  });

  it("a network failure after sending keeps the log entry as unknown; undo then reverses the change that did land", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    const flaky = async (url: string, init?: RequestInit) => {
      const r = await api.fetchFn(url, init);
      if (init?.method === "PUT") throw new TypeError("connection lost after sending");
      return r;
    };
    await expect(setActivityFeedbackTool(env, { activity_id: "i100", rpe: 8, dry_run: false }, flaky, NOW))
      .rejects.toThrow(/may or may not have gone through.*get_activity.*undo_last_write can reverse it/);
    expect(kv.store.size).toBe(1);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ tool: "set_activity_feedback", outcome: "unknown", undoable: true });
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-03T09:05:00Z"));
    expect(api.activities[0].icu_rpe).toBe(6);
  });

  it("a note whose send failed unclearly keeps its (not undoable) entry as unknown", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    const flaky = async (url: string, init?: RequestInit) => { if (init?.method === "POST") throw new TypeError("lost"); return api.fetchFn(url, init); };
    await expect(addActivityNoteTool(env, { activity_id: "i100", text: "hello", dry_run: false }, flaky, NOW)).rejects.toThrow(/^The activity note may or may not have gone through \(lost\)\..*get_activity.*cannot be undone/);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ outcome: "unknown", undoable: false });
  });

  it("reports values that did not stick", async () => {
    const api = fakeApi([zwift()], { ignorePut: true });
    const out = (await setActivityFeedbackTool(mkEnv("notes"), { activity_id: "i100", rpe: 8, add_tags: ["x"], dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.not_applied).toEqual(["icu_rpe", "tags"]);
    expect(out.summary).toMatch(/CHECK/);
  });

  it("refuses a foreign activity, a missing log, and the group being off", async () => {
    const api = fakeApi([zwift({ icu_athlete_id: "i9" }), zwift({ id: "i101" })]);
    await expect(setActivityFeedbackTool(mkEnv("notes"), { activity_id: "i100", rpe: 5, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/does not belong/);
    await expect(setActivityFeedbackTool({ ...mkEnv("notes"), UNDO_LOG: undefined } as any, { activity_id: "i101", rpe: 5, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log/);
    await expect(setActivityFeedbackTool(mkEnv("calendar"), { activity_id: "i101", rpe: 5, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(api.writes()).toEqual([]);
  });
});

describe("undo of set_activity_feedback", () => {
  it("restores RPE and feel, and removes only the tags this write added (keeps tags added since)", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 9, feel: 1, add_tags: ["key-session"], dry_run: false }, api.fetchFn, NOW);
    expect(api.activities[0]).toMatchObject({ icu_rpe: 9, feel: 1, tags: ["race", "zwift", "key-session"] });
    api.activities[0].tags.push("by-hand"); // the athlete adds a tag afterwards
    const writesBefore = api.writes().length, putsBefore = kv.puts;

    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.dry_run).toBe(true);
    expect(dry.sent).toEqual({ icu_rpe: 6, feel: 3, tags: ["race", "zwift", "by-hand"] });
    expect(api.writes().length).toBe(writesBefore);
    expect(kv.puts).toBe(putsBefore);

    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-03T10:00:00Z"));
    expect(api.activities[0]).toMatchObject({ icu_rpe: 6, feel: 3, tags: ["race", "zwift", "by-hand"] });
    expect(api.writes().at(-1)!.body).toEqual({ icu_rpe: 6, feel: 3, tags: ["race", "zwift", "by-hand"] });
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("tags only: sends only the tag list and never touches RPE or feel", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await setActivityFeedbackTool(env, { activity_id: "i100", add_tags: ["x"], dry_run: false }, api.fetchFn, NOW);
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.writes().at(-1)!.body).toEqual({ tags: ["race", "zwift"] });
  });

  it("puts back 'not set' (null) when RPE had no value before", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift({ icu_rpe: undefined })]);
    await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 7, dry_run: false }, api.fetchFn, NOW);
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.writes().at(-1)!.body).toEqual({ icu_rpe: null });
  });

  it("refuses if RPE or feel were changed again since", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 9, dry_run: false }, api.fetchFn, NOW);
    api.activities[0].icu_rpe = 4; // changed by hand
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/changed again/);
    expect(api.writes()).toHaveLength(1);
  });

  it("an undo refused by intervals.icu says so exactly, is not retried, and leaves only the original entry", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 9, dry_run: false }, api.fetchFn, NOW);
    const refuse = async (url: string, init?: RequestInit) => init?.method === "PUT" ? new Response("no", { status: 422 }) : api.fetchFn(url, init);
    await expect(undoLastWriteTool(env, { dry_run: false }, refuse, new Date("2026-12-03T10:00:00Z")))
      .rejects.toThrow(/^intervals\.icu refused the undo \(.*422.*\); nothing was changed and it was not retried\.$/);
    expect(kv.store.size).toBe(1);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ tool: "set_activity_feedback" });
  });

  it("an undo whose outcome is unclear keeps its own entry, marked unknown", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 9, dry_run: false }, api.fetchFn, NOW);
    const flaky = async (url: string, init?: RequestInit) => { if (init?.method === "PUT") throw new TypeError("lost"); return api.fetchFn(url, init); };
    await expect(undoLastWriteTool(env, { dry_run: false }, flaky, new Date("2026-12-03T10:00:00Z")))
      .rejects.toThrow(/^The undo on activity i100 may or may not have gone through \(lost\)\. Check with get_activity before retrying; run undo_last_write again/);
    const entries = [...kv.store.values()].map((v) => JSON.parse(v));
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.tool === "undo_last_write")).toMatchObject({ outcome: "unknown", undoable: false });
  });

  it("skips a note in between and undoes the newest undoable write, saying what it skipped", async () => {
    const kv = fakeKv(), env = mkEnv("notes", kv), api = fakeApi([zwift()]);
    await setActivityFeedbackTool(env, { activity_id: "i100", rpe: 9, dry_run: false }, api.fetchFn, new Date("2026-12-03T09:00:00Z"));
    await addActivityNoteTool(env, { activity_id: "i100", text: "Hard day.", dry_run: false }, api.fetchFn, new Date("2026-12-03T09:05:00Z"));
    const out = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-03T09:10:00Z"))).structuredContent as any;
    expect(out.skipped_non_undoable).toMatchObject([{ tool: "add_activity_note" }]);
    expect(out.summary).toMatch(/Skipped 1 write\(s\) that cannot be undone: add_activity_note/);
    expect(api.activities[0].icu_rpe).not.toBe(9); // the feedback was reverted
  });
});

describe("read side: source and can_edit_feedback", () => {
  const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
  const NOW2 = new Date("2026-12-02T14:00:00Z");
  const acts = [
    { id: "i100", name: "Zwift ride", type: "VirtualRide", source: "ZWIFT", start_date_local: "2026-12-02T08:00:00", moving_time: 3600, icu_training_load: 60 },
    { id: "i200", name: "Strava run", type: "Run", source: "STRAVA", start_date_local: "2026-12-01T08:00:00", moving_time: 1800, icu_training_load: 30 },
    { id: "i300", name: "No source", type: "Run", start_date_local: "2026-11-30T08:00:00", moving_time: 1800, icu_training_load: 30 },
  ];
  const fetchFn = async (url: string) => {
    if (/\/activity\/i200/.test(url)) return new Response(JSON.stringify(acts[1]));
    if (/\/activity\/i100/.test(url)) return new Response(JSON.stringify(acts[0]));
    if (url.includes("/activities?")) return new Response(JSON.stringify(acts));
    return new Response(JSON.stringify(url.includes("/wellness") ? [] : {}));
  };
  it("canEditFeedback is false only for Strava (any case) and true otherwise", () => {
    expect(canEditFeedback({ source: "STRAVA" })).toBe(false);
    expect(canEditFeedback({ source: "strava" })).toBe(false);
    expect(canEditFeedback({ source: "ZWIFT" })).toBe(true);
    expect(canEditFeedback({ source: "OAUTH_CLIENT", oauth_client_name: "HealthFit" })).toBe(true);
    expect(canEditFeedback({})).toBe(true);
  });
  it("list_activities and get_snapshot.recentActivities carry both fields", async () => {
    const list: any = ((await listActivitiesTool(env, { days: 7 }, fetchFn, NOW2)) as any).structuredContent;
    const by = Object.fromEntries(list.activities.map((a: any) => [a.name, a]));
    expect(by["Zwift ride"]).toMatchObject({ source: "ZWIFT", can_edit_feedback: true });
    expect(by["Strava run"]).toMatchObject({ source: "STRAVA", can_edit_feedback: false });
    expect(by["No source"].can_edit_feedback).toBe(true);
    expect(by["No source"].source).toBeUndefined();
    const snap: any = ((await snapshotTool(env, fetchFn, NOW2)) as any).structuredContent;
    expect(snap.recentActivities.find((a: any) => a.name === "Strava run")).toMatchObject({ source: "STRAVA", can_edit_feedback: false });
  });
  it("get_activity (summary and full) carries them", async () => {
    const s: any = ((await activityTool(env, { id: "i200" }, fetchFn, NOW2)) as any).structuredContent;
    expect(s.activity).toMatchObject({ source: "STRAVA", can_edit_feedback: false });
    const z: any = ((await activityTool(env, { id: "i100", detail: "full" }, fetchFn, NOW2)) as any).structuredContent;
    expect(z.activity).toMatchObject({ source: "ZWIFT", can_edit_feedback: true });
  });
});
