// add_calendar_event and its undo (issue #55). Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { addCalendarEventTool, calendarKey, findByKey, getEventById, slugify } from "../src/calendarwrite";
import { IntervalsError } from "../src/intervals";
import { LIVE_TEST_NOTE, OLD_LOG_ENTRY_FOR_LIVE_NOTE, liveCalendar } from "./liveCalendar";
import { getCalendar } from "../src/calendar";
import { WriteRefused, checkWrite, guardedWrite, isGmanOwned, type WriteEnv } from "../src/writes";
import { registerWriteTools, undoLastWriteTool } from "../src/writetools";
import { fakeUndoLog } from "./fakeUndoLog";

const NOW = new Date("2026-12-03T09:00:00Z");

const fakeKv = fakeUndoLog;
const mkEnv = (groups: string, kv = fakeKv()): WriteEnv & { UNDO_LOG: any } =>
  ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups, UNDO_LOG: kv as any }) as any;

// The fake calendar behaves like the live one (own UUID uid, end_date_local added, upsertOnUid never matches): see liveCalendar.ts.
const fakeCalendar = liveCalendar;

const sick = { category: "SICK" as const, start_date: "2026-11-02", end_date: "2026-11-06", name: "Flu" };
// Live-shaped: Intervals' own UUID uid (NOT our key), end_date_local added by the server.
const owned = (over: any = {}) => ({
  id: 7, uid: "3b9c1d52-7e0a-4f33-9a52-0c1f6d7e8a90", category: "SICK", start_date_local: "2026-11-02T00:00:00", end_date_local: "2026-11-06T00:00:00",
  name: "Flu", external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"], ...over,
});

describe("registration", () => {
  const names = (groups: string | undefined) => {
    const seen: string[] = [];
    registerWriteTools({ registerTool: (n) => void seen.push(n) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups });
    return seen;
  };
  it("with the group off no calendar tool exists", () => {
    for (const g of [undefined, "", "thresholds", "notes", "plan"]) expect(names(g)).not.toContain("add_calendar_event");
  });
  it("with calendar on it is registered as tier tell, not read-only", () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "calendar" });
    expect(cfgs.add_calendar_event._meta.tier).toBe("tell");
    expect(cfgs.add_calendar_event.annotations.readOnlyHint).toBe(false);
    expect(cfgs.add_calendar_event.description).toMatch(/can be undone/);
    expect(cfgs.add_calendar_event.description).toMatch(/never WORKOUT or PLAN/);
  });
  it("the real wrangler.toml enables the calendar group (approved 2 Dec 2026)", async () => {
    // @ts-ignore: vite's ?raw import gives the file text
    const toml: string = (await import("../wrangler.toml?raw")).default;
    const line = toml.match(/^WRITE_GROUPS = "(.*)"$/m);
    expect(line).not.toBeNull();
    expect(line![1].split(",").map((s) => s.trim())).toContain("calendar");
  });
});

describe("key and slug", () => {
  it("is deterministic and plain", () => {
    expect(calendarKey("SICK", "2026-11-02", "Flu")).toBe("gman-sick-2026-11-02-flu");
    expect(calendarKey("RACE_A", "2026-12-12", "Big Race!")).toBe("gman-racea-2026-12-12-big-race");
    expect(slugify("  Flu / chest infection!! ")).toBe("flu-chest-infection");
    expect(slugify("???")).toBe("entry");
    expect(slugify("x".repeat(80)).length).toBeLessThanOrEqual(40);
  });
});

describe("add_calendar_event", () => {
  it("dry run (the default) sends nothing but reads, and writes no KV", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    for (const dry_run of [undefined, true]) {
      const out = (await addCalendarEventTool(env, { ...sick, dry_run }, api.fetchFn, NOW)).structuredContent as any;
      expect(out.dry_run).toBe(true);
      expect(out.event).toEqual({
        category: "SICK", start_date_local: "2026-11-02T00:00:00", end_date_local: "2026-11-07T00:00:00", name: "Flu",
        external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"],
      });
      expect(out.key).toBe("gman-sick-2026-11-02-flu");
      expect(out.request.method).toBe("POST");
      expect(out.request.path).toBe("/api/v1/athlete/i0/events?upsertOnUid=false");
    }
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("a real write posts external_id and the g-man tag (and NO uid) with upsertOnUid=false, logs once, and says it can be undone", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    const out = (await addCalendarEventTool(env, { ...sick, description: "Chesty", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "POST", url: "https://intervals.icu/api/v1/athlete/i0/events?upsertOnUid=false" });
    expect(api.writes()[0].body).toMatchObject({ external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"], description: "Chesty" });
    expect(Object.keys(api.writes()[0].body)).not.toContain("uid");
    expect(out.summary).toBe("Added SICK 2026-11-02 to 2026-11-06: Flu (written, can be undone)");
    expect(out.event_id).toBe(100);
    expect(out.key).toBe("gman-sick-2026-11-02-flu");
    expect(kv.puts).toBe(2); // the log before the write, and the same entry again with the event id
    expect(kv.store.size).toBe(1);
    const entry = JSON.parse([...kv.store.values()][0]);
    expect(entry).toMatchObject({ tool: "add_calendar_event", group: "calendar", undoable: true, previous: {}, endpoint: { method: "POST" }, result_ids: { event_id: 100 } });
    expect(JSON.stringify(out) + [...kv.store.values()].join()).not.toMatch(/secret-key|Basic /);
  });

  it("THE LIVE REPEAT: the same NOTE added twice writes once; the second call says no_change, sends nothing, logs nothing; ONE undo removes it", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = liveCalendar();
    const note = { category: "NOTE" as const, start_date: "2026-12-05", name: "test", dry_run: false };
    await addCalendarEventTool(env, note, api.fetchFn, NOW);
    expect(api.writes()).toHaveLength(1);
    const logWrites = kv.puts, entries = kv.store.size;
    // Intervals added its own end_date_local and uid to the single-day note; they must not count as a difference.
    expect(api.events[0].end_date_local).toBeDefined();
    for (const dry_run of [false, true]) {
      const again = (await addCalendarEventTool(env, { ...note, dry_run }, api.fetchFn, NOW)).structuredContent as any;
      expect(again.no_change).toBe(true);
      expect(again.nothing_to_change).toBe(true);
      expect(again.undoable).toBe(false);
      expect(again.summary).toBe("NOTE 2026-12-05: 'test' is already on the calendar (nothing written)");
    }
    expect(api.writes()).toHaveLength(1); // no PUT
    expect(kv.puts).toBe(logWrites); // no log write
    expect(kv.store.size).toBe(entries);
    // One undo takes the note away (the first undo is NOT a no-op restore of an identical copy).
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.events).toHaveLength(0);
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("a real change to an existing entry (new description) is still an update with a log entry", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = liveCalendar();
    const note = { category: "NOTE" as const, start_date: "2026-12-05", name: "test" };
    await addCalendarEventTool(env, { ...note, dry_run: false }, api.fetchFn, NOW);
    const out = (await addCalendarEventTool(env, { ...note, description: "more", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.no_change).toBeUndefined();
    expect(api.writes().map((w) => w.method)).toEqual(["POST", "PUT"]);
    expect(kv.store.size).toBe(2);
  });

  it("refuses categories that are not on the list, and bad dates or names, sending nothing", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    for (const category of ["WORKOUT", "PLAN", "TARGET", "SET_EFTP", "sick"]) {
      await expect(addCalendarEventTool(env, { ...sick, category: category as any, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    }
    await expect(addCalendarEventTool(env, { ...sick, start_date: "2026-02-31", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/start_date/);
    await expect(addCalendarEventTool(env, { ...sick, end_date: "2026-11-01", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/end_date/);
    await expect(addCalendarEventTool(env, { ...sick, name: "  ", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/name/);
    await expect(addCalendarEventTool(env, { ...sick, name: "x".repeat(101), dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/name/);
    expect(api.calls).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("refuses when the group is off, even called directly", async () => {
    const api = fakeCalendar();
    await expect(addCalendarEventTool(mkEnv(""), { ...sick, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    await expect(addCalendarEventTool(mkEnv("thresholds,notes"), { ...sick, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(api.calls).toEqual([]);
  });

  it("no write if the undo log is missing, or the existing-entry look-up fails; a failed POST removes its log entry", async () => {
    const api = fakeCalendar();
    await expect(addCalendarEventTool({ ...mkEnv("calendar"), UNDO_LOG: undefined } as any, { ...sick, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log/);
    expect(api.writes()).toEqual([]);
    const blind = fakeCalendar([], { failGet: true });
    await expect(addCalendarEventTool(mkEnv("calendar"), { ...sick, dry_run: false }, blind.fetchFn, NOW)).rejects.toThrow(/nothing was written/);
    expect(blind.writes()).toEqual([]);
    const kv = fakeKv(), bad = fakeCalendar([], { failPost: 500 });
    await expect(addCalendarEventTool(mkEnv("calendar", kv), { ...sick, dry_run: false }, bad.fetchFn, NOW)).rejects.toThrow(/status 500/);
    expect(kv.store.size).toBe(0);
  });

  it("asking twice finds the first one by key and does a PUT by id (not a POST), with no duplicate", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    await addCalendarEventTool(env, { ...sick, description: "first", dry_run: false }, api.fetchFn, NOW);
    expect(api.events).toHaveLength(1);
    expect(api.events[0].uid).toMatch(/^[0-9a-f-]{36}$/); // Intervals' own UUID, not our key
    const dry = (await addCalendarEventTool(env, { ...sick, description: "second" }, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.replaces_existing).toBe(true);
    expect(dry.request).toMatchObject({ method: "PUT", path: "/api/v1/athlete/i0/events/100" });
    await addCalendarEventTool(env, { ...sick, description: "second", dry_run: false }, api.fetchFn, NOW);
    expect(api.writes().map((w) => w.method)).toEqual(["POST", "PUT"]);
    expect(api.writes()[1].url).toBe("https://intervals.icu/api/v1/athlete/i0/events/100");
    expect(Object.keys(api.writes()[1].body)).not.toContain("uid");
    expect(api.events).toHaveLength(1); // no duplicate
    expect(api.events[0].description).toBe("second");
  });

  it("an update keeps the previous version for undo, and keeps tags the athlete added", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar([owned({ description: "old text", tags: ["g-man", "mine"] })]);
    const dry = (await addCalendarEventTool(env, { ...sick, description: "new text" }, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.previous_version.description).toBe("old text");
    expect(dry.previous_version.uid).toBeUndefined();
    await addCalendarEventTool(env, { ...sick, description: "new text", dry_run: false }, api.fetchFn, NOW);
    expect(api.events[0].description).toBe("new text");
    expect(api.events[0].tags).toEqual(["g-man", "mine"]);
    const entry = JSON.parse([...kv.store.values()][0]);
    expect(entry.previous.description).toBe("old text");
    expect(entry.result_ids).toEqual({ event_id: 7 });
  });

  it("refuses to touch an event with the same key that is not tagged g-man", async () => {
    const api = fakeCalendar([owned({ tags: [] })]);
    await expect(addCalendarEventTool(mkEnv("calendar"), { ...sick, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not ours/);
    expect(api.writes()).toEqual([]);
  });

  it("refuses a non-owned event: our uid-looking text in uid does not count, and no tag or a foreign external_id is never changed", async () => {
    // An event the athlete made whose UID happens to look like ours but whose external_id is not: not found by key, so a NEW entry is created beside it.
    const mine = { id: 3, uid: "gman-sick-2026-11-02-flu", category: "SICK", name: "Flu", start_date_local: "2026-11-02T00:00:00", tags: [] };
    const api = fakeCalendar([mine]);
    await addCalendarEventTool(mkEnv("calendar"), { ...sick, dry_run: false }, api.fetchFn, NOW);
    expect(api.writes().map((w) => w.method)).toEqual(["POST"]);
    expect(api.events.find((e) => e.id === 3)).toEqual(mine); // untouched
  });

  it("clears the get_calendar cache so the new entry shows at once", async () => {
    const store = new Map<string, string>();
    const cache: any = {
      match: async (k: Request) => (store.has(k.url) ? new Response(store.get(k.url)) : undefined),
      put: async (k: Request, v: Response) => { store.set(k.url, await v.text()); },
    };
    const env = mkEnv("calendar"), api = fakeCalendar();
    const reader = (url: string) => api.fetchFn(url);
    const before: any = await getCalendar(env, {}, NOW, reader, cache);
    expect(before.events).toEqual([]);
    expect(((await getCalendar(env, {}, NOW, reader, cache)) as any).events).toEqual([]);
    // A real write, with the cache passed through the same clear function the tool uses.
    const { clearCalendarCache } = await import("../src/calendar");
    await addCalendarEventTool(env, { category: "NOTE", start_date: "2026-12-05", name: "Dentist", dry_run: false }, api.fetchFn, NOW);
    await clearCalendarCache(env, cache);
    const after: any = await getCalendar(env, {}, NOW, reader, cache);
    expect(after.events.map((e: any) => e.name)).toEqual(["Dentist"]);
    expect(after.events[0].gman_owned).toBe(true);
  });
});

describe("the guard itself (allowlist, ownership fields, bans)", () => {
  const env = mkEnv("thresholds,calendar,notes,plan,wellness");
  const good = () => ({
    category: "SICK", start_date_local: "2026-11-02T00:00:00", name: "Flu", external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"],
  });
  const post = (body: any, query: any = { upsertOnUid: false }) => ({ method: "POST" as const, path: "athlete/i0/events", query, body });

  it("accepts a good body", () => { expect(() => checkWrite(env, post(good()))).not.toThrow(); });

  it("throws on any extra field", () => {
    for (const field of ["color", "icu_training_load", "workout_doc", "file_contents", "id", "hide_from_athlete"]) {
      expect(() => checkWrite(env, post({ ...good(), [field]: 1 }))).toThrow(/not allowed/);
    }
  });
  it("throws on a category outside the list (WORKOUT, PLAN, others)", () => {
    for (const category of ["WORKOUT", "PLAN", "TARGET", "SET_EFTP", "SEASON_START"]) {
      expect(() => checkWrite(env, post({ ...good(), category }))).toThrow(/category/);
    }
    for (const category of ["SICK", "INJURED", "HOLIDAY", "NOTE", "RACE_A", "RACE_B", "RACE_C"]) {
      expect(() => checkWrite(env, post({ ...good(), category }))).not.toThrow();
    }
  });
  it("REFUSES a uid in the body (create and update), and a body without a gman- external_id or without the g-man tag", () => {
    const put = (body: any) => ({ method: "PUT" as const, path: "athlete/i0/events/7", body, group: "calendar" as const });
    for (const uid of ["gman-sick-2026-11-02-flu", "9f3260a0-aa28-4c7a-8d42-77f21a1435be", "mine-1"]) {
      expect(() => checkWrite(env, post({ ...good(), uid }))).toThrow(/uid/);
      expect(() => checkWrite(env, put({ ...good(), uid }))).toThrow(/uid/);
    }
    expect(() => checkWrite(env, post({ ...good(), external_id: "mine-1" }))).toThrow(/external_id/);
    expect(() => checkWrite(env, post({ ...good(), external_id: "gman-2026W49-thu-ftp-test" }))).toThrow(/external_id/); // a plan key is not a calendar key
    expect(() => checkWrite(env, put({ ...good(), external_id: "mine-1" }))).toThrow(/external_id/);
    const noKey: any = good(); delete noKey.external_id;
    expect(() => checkWrite(env, post(noKey))).toThrow(/external_id/);
    expect(() => checkWrite(env, post({ ...good(), tags: ["other"] }))).toThrow(/g-man/);
    expect(() => checkWrite(env, put({ ...good(), tags: [] }))).toThrow(/g-man/);
    expect(() => checkWrite(env, put(good()))).not.toThrow();
  });
  it("a create needs upsertOnUid=false (the spec requires the query) and allows no other query; a PUT takes no query", () => {
    expect(() => checkWrite(env, post(good(), {}))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, post(good(), { upsertOnUid: true }))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, post(good(), { upsertOnUid: false, upsert: true }))).toThrow(/query/);
    expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/events/7", body: good(), group: "calendar", query: { upsertOnUid: false } })).toThrow(/query/);
  });
  it("a calendar PUT by id is refused when the calendar group is off, and never matches the range PUT", () => {
    expect(() => checkWrite(mkEnv("plan"), { method: "PUT", path: "athlete/i0/events/7", body: good(), group: "calendar" })).toThrow(/not enabled/);
    expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/events", body: good(), group: "calendar" })).toThrow(/banned/);
  });
  it("only the configured athlete, only the plain events path", () => {
    expect(() => checkWrite(env, { ...post(good()), path: "athlete/other/events" })).toThrow(/wrong athlete/);
    expect(() => checkWrite(env, { ...post(good()), path: "athlete/i0/events/bulk" })).toThrow(/needs a list/); // the plan group's bulk endpoint, never a single object
  });
  it("single-id DELETE is allowed with no body or query; range, bulk and extra bits stay banned", async () => {
    expect(() => checkWrite(env, { method: "DELETE", path: "athlete/i0/events/42" })).not.toThrow();
    expect(() => checkWrite(env, { method: "DELETE", path: "athlete/i0/events/42", query: { others: true } })).toThrow(/query/);
    expect(() => checkWrite(env, { method: "DELETE", path: "athlete/i0/events/42", body: { a: 1 } })).toThrow(/no body/);
    expect(() => checkWrite(env, { method: "DELETE", path: "athlete/i0/events/abc" })).toThrow(/allowlist/);
    expect(() => checkWrite(env, { method: "DELETE", path: "athlete/other/events/42" })).toThrow(/wrong athlete/);
    for (const req of [
      { method: "DELETE", path: "athlete/i0/events" },
      { method: "PUT", path: "athlete/i0/events", body: { a: 1 } },
      { method: "DELETE", path: "athlete/i0/events/bulk-delete" },
      { method: "PUT", path: "athlete/i0/events/bulk-delete", body: [] },
      { method: "POST", path: "athlete/i0/events/42/mark-done", body: { a: 1 } },
      { method: "DELETE", path: "activity/i1" },
    ] as any[]) {
      let sent = 0;
      await expect(guardedWrite(env, req, async () => { sent++; return new Response("{}"); })).rejects.toThrow(WriteRefused);
      expect(sent).toBe(0);
    }
  });
  it("isGmanOwned needs BOTH a gman- external_id and the tag, and ignores the uid", () => {
    expect(isGmanOwned(owned())).toBe(true); // the uid is Intervals' own UUID
    expect(isGmanOwned(LIVE_TEST_NOTE)).toBe(true);
    expect(isGmanOwned(owned({ tags: [] }))).toBe(false);
    expect(isGmanOwned(owned({ external_id: "x-1" }))).toBe(false);
    expect(isGmanOwned(owned({ external_id: undefined, uid: "gman-x" }))).toBe(false); // a gman- uid alone is not ownership
    expect(isGmanOwned(owned({ external_id: undefined }))).toBe(false);
  });
});

describe("undo of add_calendar_event", () => {
  it("add then undo: dry run and real both find the event by the logged id and DELETE it by id, leaving the athlete's own entry", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    const api = fakeCalendar([{ id: 1, category: "NOTE", name: "Mine", start_date_local: "2026-11-02T00:00:00", tags: [] }]);
    await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW);
    expect(api.events).toHaveLength(2);
    expect(api.events[1].uid).not.toBe("gman-sick-2026-11-02-flu"); // the server's own UUID
    const putsBefore = kv.puts, writesBefore = api.writes().length;

    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.dry_run).toBe(true);
    expect(dry.found_by).toBe("event id");
    expect(dry.request).toEqual({ method: "DELETE", path: "/api/v1/athlete/i0/events/100" });
    expect(kv.puts).toBe(putsBefore);
    expect(api.writes().length).toBe(writesBefore);
    expect(api.calls.at(-1)).toMatchObject({ method: "GET", url: "https://intervals.icu/api/v1/athlete/i0/events/100" });

    const real = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(real.summary).toMatch(/removed the calendar entry gman-sick-2026-11-02-flu/);
    expect(api.writes().at(-1)).toMatchObject({ method: "DELETE", url: "https://intervals.icu/api/v1/athlete/i0/events/100" });
    expect(api.events.map((e) => e.id)).toEqual([1]);
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("the undo still works when the second log save (the event id) failed: it falls back to the key", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    const realUpdate = kv.update.bind(kv);
    let n = 0;
    kv.update = async (k: string, e: any) => { if (++n >= 1) throw new Error("log down"); return realUpdate(k, e); };
    const api = fakeCalendar();
    const out = (await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.summary).toMatch(/written/); // the write did not fail
    expect(JSON.parse([...kv.store.values()][0]).result_ids).toBeUndefined();
    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.found_by).toBe("key");
    expect(dry.request).toEqual({ method: "DELETE", path: "/api/v1/athlete/i0/events/100" });
  });

  it("THE LIVE NOTE: an old log entry (no ids, uid = external_id = key) undoes via the key, DELETE by the live id", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    kv.store.set("2026-12-02T08:00:00.000Z-abcd", JSON.stringify(OLD_LOG_ENTRY_FOR_LIVE_NOTE));
    const api = fakeCalendar([LIVE_TEST_NOTE, { id: 5, category: "NOTE", name: "Other", start_date_local: "2026-12-05T00:00:00", tags: [] }]);

    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.dry_run).toBe(true);
    expect(dry.summary).not.toMatch(/already gone/);
    expect(dry.found_by).toBe("key");
    expect(dry.key).toBe("gman-note-2026-12-05-test");
    expect(dry.request).toEqual({ method: "DELETE", path: "/api/v1/athlete/i0/events/163293476" });
    expect(api.calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET https://intervals.icu/api/v1/athlete/i0/events?oldest=2026-12-05&newest=2026-12-05"]);
    expect(api.events).toHaveLength(2);

    const real = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(real.summary).toMatch(/removed the calendar entry gman-note-2026-12-05-test/);
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "DELETE", url: "https://intervals.icu/api/v1/athlete/i0/events/163293476" });
    expect(api.events.map((e) => e.id)).toEqual([5]); // the other note on that day is untouched
  });

  it("an old log entry of an UPDATE (previous holds a uid) is restored by PUT with no uid in the body", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    const key = "gman-sick-2026-11-02-flu";
    kv.store.set("2026-12-02T08:00:00.000Z-abcd", JSON.stringify({
      tool: "add_calendar_event", time: "2026-12-02T08:00:00.000Z", group: "calendar", endpoint: { method: "POST", path: "athlete/i0/events" }, undoable: true,
      previous: { category: "SICK", start_date_local: "2026-11-02T00:00:00", name: "Flu", description: "old", uid: key, external_id: key, tags: ["g-man"] },
      new: { category: "SICK", start_date_local: "2026-11-02T00:00:00", name: "Flu", description: "new", uid: key, external_id: key, tags: ["g-man"] },
      before_record: { id: 7 },
    }));
    const api = fakeCalendar([owned({ description: "new" })]);
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "PUT", url: "https://intervals.icu/api/v1/athlete/i0/events/7" });
    expect(Object.keys(api.writes()[0].body)).not.toContain("uid");
    expect(api.events[0].description).toBe("old");
  });

  it("an update: undo restores the previous version by PUT, not a delete and not a POST", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar([owned({ description: "old text" })]);
    await addCalendarEventTool(env, { ...sick, description: "new text", dry_run: false }, api.fetchFn, NOW);
    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.restored_previous_version).toBe(true);
    expect(dry.request).toMatchObject({ method: "PUT", path: "/api/v1/athlete/i0/events/7" });
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.writes().map((w) => w.method)).toEqual(["PUT", "PUT"]);
    expect(api.events).toHaveLength(1);
    expect(api.events[0].description).toBe("old text");
  });

  it("tolerates Intervals adding end_date_local (the drift check looks at name, description, category only)", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    await addCalendarEventTool(env, { category: "NOTE", start_date: "2026-12-05", name: "test", dry_run: false }, api.fetchFn, NOW);
    expect(api.events[0].end_date_local).toBe("2026-12-06T00:00:00"); // added by the server, never sent
    expect(api.writes()[0].body.end_date_local).toBeUndefined();
    const real = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(real.dry_run).toBe(false);
    expect(api.events).toEqual([]);
  });

  it("refuses an event that is not ours (no tag, or a non-gman external_id) or was edited since, and sends nothing", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW);
    api.events[0].tags = []; // somebody removed our tag
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not ours|not tagged/);
    api.events[0].tags = ["g-man"];
    api.events[0].external_id = "someone-else";
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not ours|not tagged/);
    api.events[0].external_id = "gman-sick-2026-11-02-flu";
    api.events[0].name = "Edited by hand";
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/changed again/);
    expect(api.writes().filter((w) => w.method === "DELETE")).toEqual([]);
    expect(api.events).toHaveLength(1);
  });

  it("'already gone' is said ONLY for a 404 (or a key not on that day); any other read error is an error, never 'nothing to undo'", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW);
    const broken = fakeCalendar(api.events, { failById: 500 });
    await expect(undoLastWriteTool(env, {}, broken.fetchFn, NOW)).rejects.toThrow(/Could not read the calendar/);
    await expect(undoLastWriteTool(env, { dry_run: false }, broken.fetchFn, NOW)).rejects.toThrow(/Could not read the calendar/);
    expect(JSON.parse([...kv.store.values()][0]).undone_at).toBeUndefined();
    api.events.length = 0; // deleted by hand: the GET by id now answers 404
    const out = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.summary).toMatch(/already gone/);
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("an old entry whose key is not on that day is 'already gone'; a failed day read is an error", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    kv.store.set("2026-12-02T08:00:00.000Z-abcd", JSON.stringify(OLD_LOG_ENTRY_FOR_LIVE_NOTE));
    const empty = fakeCalendar([]);
    expect(((await undoLastWriteTool(env, {}, empty.fetchFn, NOW)).structuredContent as any).summary).toMatch(/already gone/);
    const blind = fakeCalendar([LIVE_TEST_NOTE], { failGet: true });
    await expect(undoLastWriteTool(env, {}, blind.fetchFn, NOW)).rejects.toThrow(/Could not read the calendar/);
  });
});

describe("findByKey and getEventById", () => {
  it("findByKey matches the external_id on that day only, never the uid", async () => {
    const api = fakeCalendar([LIVE_TEST_NOTE, { id: 2, uid: "gman-note-2026-12-05-test", category: "NOTE", start_date_local: "2026-12-05T00:00:00", tags: [] }]);
    expect((await findByKey(mkEnv("calendar"), "gman-note-2026-12-05-test", "2026-12-05", api.fetchFn))?.id).toBe(163293476);
    expect(await findByKey(mkEnv("calendar"), "gman-note-2026-12-05-test", "2026-12-06", api.fetchFn)).toBeUndefined();
    expect(await findByKey(mkEnv("calendar"), LIVE_TEST_NOTE.uid, "2026-12-05", api.fetchFn)).toBeUndefined();
  });
  it("getEventById is undefined ONLY for a 404 and throws on anything else", async () => {
    const api = fakeCalendar([LIVE_TEST_NOTE]);
    expect((await getEventById(mkEnv("calendar"), 163293476, api.fetchFn))?.name).toBe("test");
    expect(await getEventById(mkEnv("calendar"), 999, api.fetchFn)).toBeUndefined();
    for (const status of [500, 401, 403, 429]) {
      await expect(getEventById(mkEnv("calendar"), 1, fakeCalendar([], { failById: status }).fetchFn)).rejects.toBeInstanceOf(IntervalsError);
    }
    await expect(getEventById(mkEnv("calendar"), "1; DROP", api.fetchFn)).rejects.toThrow();
  });
});

describe("get_calendar identity fields", () => {
  it("shows key (= external_id), keeps uid, and marks the live note as ours", async () => {
    const env = mkEnv("calendar");
    const api = fakeCalendar([LIVE_TEST_NOTE]);
    const r: any = await getCalendar(env, {}, NOW, (u: string) => api.fetchFn(u), null);
    expect(r.events[0]).toMatchObject({ key: "gman-note-2026-12-05-test", external_id: "gman-note-2026-12-05-test", uid: LIVE_TEST_NOTE.uid, gman_owned: true });
  });
});

// ---------------------------------------------------------------------------------------------
// 2 Dec 2026 live findings: race type, intervals.icu's error text, and the inclusive end date.
// ---------------------------------------------------------------------------------------------
const LIVE_BIKEPACKING = {
  id: 163393051, external_id: "gman-note-2026-09-18-bikepacking-trip-3-days", category: "NOTE",
  start_date_local: "2026-09-18T00:00:00", end_date_local: "2026-09-20T00:00:00", name: "Bikepacking trip (3 days)", tags: ["g-man"],
};
const zrl = { category: "RACE_B" as const, start_date: "2026-12-08", name: "ZRL race" };

describe("race sport type", () => {
  it("a race without a type is refused BEFORE any request, in a dry run and a real run", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    for (const dry_run of [true, false]) {
      await expect(addCalendarEventTool(env, { ...zrl, dry_run }, api.fetchFn, NOW)).rejects.toThrow(/a race needs a sport type.*VirtualRide/);
    }
    expect(api.calls).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("a race with a type sends type in the body (RACE_A, B and C alike)", async () => {
    const env = mkEnv("calendar"), api = fakeCalendar();
    for (const category of ["RACE_A", "RACE_B", "RACE_C"] as const) {
      await addCalendarEventTool(env, { category, start_date: "2026-12-08", name: `ZRL ${category}`, type: "VirtualRide", dry_run: false }, api.fetchFn, NOW);
    }
    expect(api.writes()).toHaveLength(3);
    expect(api.writes()[0].body).toEqual({
      category: "RACE_A", start_date_local: "2026-12-08T00:00:00", name: "ZRL RACE_A", type: "VirtualRide",
      external_id: "gman-racea-2026-12-08-zrl-race-a", tags: ["g-man"],
    });
  });

  it("type is optional for a NOTE and is sent when given; a repeat with the same type is no_change, a different type is a PUT", async () => {
    const env = mkEnv("calendar"), api = fakeCalendar();
    const note = { category: "NOTE" as const, start_date: "2026-12-05", name: "ride out", type: "Ride" as const, dry_run: false };
    await addCalendarEventTool(env, note, api.fetchFn, NOW);
    expect(api.writes()[0].body.type).toBe("Ride");
    expect(((await addCalendarEventTool(env, note, api.fetchFn, NOW)).structuredContent as any).no_change).toBe(true);
    await addCalendarEventTool(env, { ...note, type: "Run" }, api.fetchFn, NOW);
    expect(api.writes().map((w) => w.method)).toEqual(["POST", "PUT"]);
    expect(api.writes()[1].body.type).toBe("Run");
  });

  it("the guard accepts a type from the list and rejects anything else (create and update)", () => {
    const env = mkEnv("calendar");
    const body = (type: unknown) => ({ category: "RACE_A", start_date_local: "2026-12-08T00:00:00", name: "x", external_id: "gman-racea-2026-12-08-x", tags: ["g-man"], type });
    for (const t of ["Ride", "VirtualRide", "GravelRide", "MountainBikeRide", "Run", "VirtualRun", "TrailRun"]) {
      expect(() => checkWrite(env, { method: "POST", path: "athlete/i0/events", query: { upsertOnUid: false }, body: body(t) })).not.toThrow();
    }
    for (const t of ["Swim", "ride", 5, null, ""]) {
      expect(() => checkWrite(env, { method: "POST", path: "athlete/i0/events", query: { upsertOnUid: false }, body: body(t) })).toThrow(/type must be one of/);
      expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/events/9", body: body(t), group: "calendar" })).toThrow(/type must be one of/);
    }
  });

  it("undo of an update keeps type in the previous version and restores it; hand-changed type blocks the undo", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    const race = { ...zrl, type: "VirtualRide" as const, dry_run: false };
    await addCalendarEventTool(env, race, api.fetchFn, NOW);
    await addCalendarEventTool(env, { ...race, type: "Ride" }, api.fetchFn, NOW);
    const entry = JSON.parse([...kv.store.values()][1]);
    expect(entry.previous.type).toBe("VirtualRide");
    api.events[0].type = "Run"; // the athlete changed it by hand
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/type/);
    api.events[0].type = "Ride";
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.events[0].type).toBe("VirtualRide");
  });
});

describe("intervals.icu's error text", () => {
  const refusing = (status: number, text: string) => async (url: string, init?: RequestInit) =>
    (init?.method ?? "GET") === "GET" ? new Response("[]") : new Response(text, { status });

  it("a 422 with a body is shown in the refusal, the log entry is removed, and no key or auth header appears", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    const body = '<html><body><h1>Unprocessable</h1>\n\n  Sport type is required\tfor races  secret-key  ' + btoa("API_KEY:secret-key") + "</body></html>";
    let message = "";
    try {
      await addCalendarEventTool(env, { ...zrl, type: "VirtualRide", dry_run: false }, refusing(422, body), NOW);
    } catch (e: any) { message = e.message; }
    expect(message).toMatch(/^intervals\.icu refused the calendar entry \(status 422: Unprocessable Sport type is required for races/);
    expect(message).toMatch(/; nothing was changed$/);
    expect(message).not.toMatch(/secret-key|Basic |Authorization|<|\n/);
    expect(message).not.toContain(btoa("API_KEY:secret-key"));
    expect(kv.store.size).toBe(0);
  });

  it("keeps only the first 300 characters, and a body-less error gives the old message", async () => {
    const env = mkEnv("calendar");
    await expect(addCalendarEventTool(env, { ...zrl, type: "Ride", dry_run: false }, refusing(422, "x".repeat(2000)), NOW))
      .rejects.toThrow(new RegExp(`\\(status 422: x{300}\\); nothing was changed$`));
    await expect(addCalendarEventTool(env, { ...zrl, type: "Ride", dry_run: false }, refusing(500, ""), NOW))
      .rejects.toThrow(/\(status 500\); nothing was changed$/);
  });

  it("IntervalsError from a failed GET carries the detail too, and never the key", async () => {
    const { intervalsGet } = await import("../src/intervals");
    const err: any = await intervalsGet(mkEnv("calendar"), "events", async () => new Response("<b>bad</b> range secret-key", { status: 400 })).catch((e) => e);
    expect(err).toBeInstanceOf(IntervalsError);
    expect(err.detail).toBe("bad range [removed]");
    expect(JSON.stringify(err) + err.message).not.toContain("secret-key");
  });
});

describe("inclusive end date (intervals.icu's end_date_local is exclusive)", () => {
  it("a multi-day entry sends end + 1 day; the summary shows the inclusive range", async () => {
    const env = mkEnv("calendar"), api = fakeCalendar();
    const note = { category: "NOTE" as const, start_date: "2026-09-18", end_date: "2026-09-20", name: "Bikepacking trip (3 days)" };
    const dry = (await addCalendarEventTool(env, note, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.event.end_date_local).toBe("2026-09-21T00:00:00");
    expect(dry.summary).toBe("Added NOTE 2026-09-18 to 2026-09-20: Bikepacking trip (3 days) (dry run, nothing written)");
    const real = (await addCalendarEventTool(env, { ...note, dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()[0].body.end_date_local).toBe("2026-09-21T00:00:00");
    expect(real.summary).toBe("Added NOTE 2026-09-18 to 2026-09-20: Bikepacking trip (3 days) (written, can be undone)");
  });

  it("a month end rolls over correctly", async () => {
    const env = mkEnv("calendar"), api = fakeCalendar();
    await addCalendarEventTool(env, { category: "HOLIDAY", start_date: "2026-12-28", end_date: "2026-12-31", name: "Away", dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()[0].body.end_date_local).toBe("2027-01-01T00:00:00");
  });

  it("repeating a multi-day request is no_change; a single-day repeat is no_change (with or without end_date = start_date)", async () => {
    const env = mkEnv("calendar"), api = fakeCalendar();
    const multi = { ...sick, dry_run: false };
    await addCalendarEventTool(env, multi, api.fetchFn, NOW);
    expect(((await addCalendarEventTool(env, multi, api.fetchFn, NOW)).structuredContent as any).no_change).toBe(true);
    const one = { category: "NOTE" as const, start_date: "2026-12-05", name: "test", dry_run: false };
    await addCalendarEventTool(env, one, api.fetchFn, NOW);
    expect(api.writes()[0].body.end_date_local).toBe("2026-11-07T00:00:00");
    expect(api.writes()[1].body.end_date_local).toBeUndefined(); // single day: nothing sent, Intervals stores start + 1
    for (const end_date of [undefined, "2026-12-05"]) {
      expect(((await addCalendarEventTool(env, { ...one, end_date }, api.fetchFn, NOW)).structuredContent as any).no_change).toBe(true);
    }
    expect(api.writes()).toHaveLength(2);
  });

  it("shrinking a stored multi-day entry to a single day sends start + 1", async () => {
    const env = mkEnv("calendar"), api = fakeCalendar();
    await addCalendarEventTool(env, { category: "NOTE", start_date: "2026-12-05", end_date: "2026-12-08", name: "test", dry_run: false }, api.fetchFn, NOW);
    await addCalendarEventTool(env, { category: "NOTE", start_date: "2026-12-05", name: "test", dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()[1]).toMatchObject({ method: "PUT" });
    expect(api.writes()[1].body.end_date_local).toBe("2026-12-06T00:00:00");
  });

  it("THE LIVE BIKEPACKING FIX: the stored 18-20 Sep event is found by key and PUT to end 2026-09-21, not no_change and not a POST; undo restores it", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar([LIVE_BIKEPACKING]);
    const req = { category: "NOTE" as const, start_date: "2026-09-18", end_date: "2026-09-20", name: "Bikepacking trip (3 days)" };
    const dry = (await addCalendarEventTool(env, req, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.no_change).toBeUndefined();
    expect(dry.replaces_existing).toBe(true);
    expect(dry.request).toMatchObject({ method: "PUT", path: "/api/v1/athlete/i0/events/163393051" });
    await addCalendarEventTool(env, { ...req, dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "PUT", url: "https://intervals.icu/api/v1/athlete/i0/events/163393051" });
    expect(api.writes()[0].body.end_date_local).toBe("2026-09-21T00:00:00");
    expect(api.events[0].end_date_local).toBe("2026-09-21T00:00:00");
    // and asking again now changes nothing
    expect(((await addCalendarEventTool(env, { ...req, dry_run: false }, api.fetchFn, NOW)).structuredContent as any).no_change).toBe(true);
    // undo puts the old (short) end back
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.events[0].end_date_local).toBe("2026-09-20T00:00:00");
  });
});

describe("get_calendar last_day", () => {
  it("is end_date_local minus one day, and absent when there is no end_date_local", async () => {
    const env = mkEnv("calendar");
    const api = fakeCalendar([
      { ...LIVE_BIKEPACKING, start_date_local: "2026-12-10T00:00:00", end_date_local: "2026-12-13T00:00:00" },
      { id: 2, category: "NOTE", start_date_local: "2026-12-11T00:00:00", name: "no end", tags: [] },
      { id: 3, category: "NOTE", start_date_local: "2026-12-12T00:00:00", end_date_local: "2026-12-13T00:00:00", name: "single", tags: [] },
      { id: 4, category: "HOLIDAY", start_date_local: "2026-12-30T00:00:00", end_date_local: "2027-01-01T00:00:00", name: "year end", tags: [] },
    ]);
    const r: any = await getCalendar(env, { days_ahead: 60 }, NOW, (u: string) => api.fetchFn(u), null);
    const byId = (id: number) => r.events.find((e: any) => e.id === id);
    expect(byId(163393051)).toMatchObject({ end_date_local: "2026-12-13T00:00:00", last_day: "2026-12-12" });
    expect(byId(2).last_day).toBeUndefined();
    expect(byId(3).last_day).toBe("2026-12-12");
    expect(byId(4).last_day).toBe("2026-12-31");
  });
});
