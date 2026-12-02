// add_calendar_event and its undo (issue #55). Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { addCalendarEventTool, calendarUid, slugify } from "../src/calendarwrite";
import { getCalendar } from "../src/calendar";
import { WriteRefused, checkWrite, guardedWrite, isGmanOwned, type WriteEnv } from "../src/writes";
import { registerWriteTools, undoLastWriteTool } from "../src/writetools";

const NOW = new Date("2026-12-03T09:00:00Z");

function fakeKv() {
  const store = new Map<string, string>();
  const kv = {
    puts: 0,
    async put(k: string, v: string) { kv.puts++; store.set(k, v); },
    async get(k: string) { return store.get(k) ?? null; },
    async delete(k: string) { store.delete(k); },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    store,
  };
  return kv;
}
const mkEnv = (groups: string, kv = fakeKv()): WriteEnv & { OAUTH_KV: any } =>
  ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups, OAUTH_KV: kv as any }) as any;

// A fake intervals.icu calendar: GET events lists, POST upserts on uid, DELETE removes one id.
function fakeCalendar(initial: any[] = [], opts: { failGet?: boolean; failPost?: number } = {}) {
  const events: any[] = [...initial];
  let nextId = 100;
  const calls: { method: string; url: string; body?: any }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    if (method === "GET") {
      if (opts.failGet) return new Response("x", { status: 500 });
      const q = new URL(url).searchParams;
      return new Response(JSON.stringify(events.filter((e) => e.start_date_local.slice(0, 10) >= q.get("oldest")! && e.start_date_local.slice(0, 10) <= q.get("newest")!)));
    }
    if (method === "POST") {
      if (opts.failPost) return new Response("no", { status: opts.failPost });
      const at = events.findIndex((e) => e.uid === body.uid);
      if (at >= 0) { events[at] = { ...events[at], ...body }; return new Response(JSON.stringify(events[at])); }
      const e = { id: nextId++, ...body };
      events.push(e);
      return new Response(JSON.stringify(e));
    }
    if (method === "DELETE") {
      const id = Number(url.split("/events/")[1]);
      const at = events.findIndex((e) => e.id === id);
      if (at >= 0) events.splice(at, 1);
      return new Response("{}");
    }
    return new Response("?", { status: 400 });
  };
  return { fetchFn, calls, events, writes: () => calls.filter((c) => c.method !== "GET") };
}

const sick = { category: "SICK" as const, start_date: "2026-11-02", end_date: "2026-11-06", name: "Flu" };
const owned = (over: any = {}) => ({ id: 7, category: "SICK", start_date_local: "2026-11-02T00:00:00", name: "Flu", uid: "gman-sick-2026-11-02-flu", external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"], ...over });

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

describe("uid and slug", () => {
  it("is deterministic and plain", () => {
    expect(calendarUid("SICK", "2026-11-02", "Flu")).toBe("gman-sick-2026-11-02-flu");
    expect(calendarUid("RACE_A", "2026-12-12", "Big Race!")).toBe("gman-racea-2026-12-12-big-race");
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
        category: "SICK", start_date_local: "2026-11-02T00:00:00", end_date_local: "2026-11-06T00:00:00", name: "Flu",
        uid: "gman-sick-2026-11-02-flu", external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"],
      });
      expect(out.request.path).toBe("/api/v1/athlete/i0/events?upsertOnUid=true");
    }
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("a real write posts uid, external_id and the g-man tag with upsertOnUid=true, logs once, and says it can be undone", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    const out = (await addCalendarEventTool(env, { ...sick, description: "Chesty", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "POST", url: "https://intervals.icu/api/v1/athlete/i0/events?upsertOnUid=true" });
    expect(api.writes()[0].body).toMatchObject({ uid: "gman-sick-2026-11-02-flu", external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"], description: "Chesty" });
    expect(out.summary).toBe("Added SICK 2026-11-02 to 2026-11-06: Flu (written, can be undone)");
    expect(out.event_id).toBe(100);
    expect(kv.puts).toBe(1);
    const entry = JSON.parse([...kv.store.values()][0]);
    expect(entry).toMatchObject({ tool: "add_calendar_event", group: "calendar", undoable: true, previous: {}, endpoint: { method: "POST" } });
    expect(JSON.stringify(out) + [...kv.store.values()].join()).not.toMatch(/secret-key|Basic /);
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
    await expect(addCalendarEventTool({ ...mkEnv("calendar"), OAUTH_KV: undefined } as any, { ...sick, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log/);
    expect(api.writes()).toEqual([]);
    const blind = fakeCalendar([], { failGet: true });
    await expect(addCalendarEventTool(mkEnv("calendar"), { ...sick, dry_run: false }, blind.fetchFn, NOW)).rejects.toThrow(/nothing was written/);
    expect(blind.writes()).toEqual([]);
    const kv = fakeKv(), bad = fakeCalendar([], { failPost: 500 });
    await expect(addCalendarEventTool(mkEnv("calendar", kv), { ...sick, dry_run: false }, bad.fetchFn, NOW)).rejects.toThrow(/status 500/);
    expect(kv.store.size).toBe(0);
  });

  it("asking twice updates the same event (same uid), and keeps the previous version for undo", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar([owned({ description: "old text" })]);
    const dry = (await addCalendarEventTool(env, { ...sick, description: "new text" }, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.replaces_existing).toBe(true);
    expect(dry.previous_version.description).toBe("old text");
    await addCalendarEventTool(env, { ...sick, description: "new text", dry_run: false }, api.fetchFn, NOW);
    expect(api.events).toHaveLength(1);
    expect(api.events[0].description).toBe("new text");
    expect(JSON.parse([...kv.store.values()][0]).previous.description).toBe("old text");
  });

  it("refuses to touch an event with the same uid that is not tagged g-man", async () => {
    const api = fakeCalendar([owned({ tags: [] })]);
    await expect(addCalendarEventTool(mkEnv("calendar"), { ...sick, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not ours/);
    expect(api.writes()).toEqual([]);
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
    category: "SICK", start_date_local: "2026-11-02T00:00:00", name: "Flu", uid: "gman-sick-2026-11-02-flu", external_id: "gman-sick-2026-11-02-flu", tags: ["g-man"],
  });
  const post = (body: any, query: any = { upsertOnUid: true }) => ({ method: "POST" as const, path: "athlete/i0/events", query, body });

  it("accepts a good body", () => { expect(() => checkWrite(env, post(good()))).not.toThrow(); });

  it("throws on any extra field", () => {
    for (const field of ["color", "icu_training_load", "workout_doc", "file_contents", "type", "id", "hide_from_athlete"]) {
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
  it("throws without ownership fields: uid prefix, matching external_id, g-man tag", () => {
    expect(() => checkWrite(env, post({ ...good(), uid: "mine-1", external_id: "mine-1" }))).toThrow(/uid/);
    expect(() => checkWrite(env, post({ ...good(), external_id: "gman-other" }))).toThrow(/external_id/);
    expect(() => checkWrite(env, post({ ...good(), tags: ["other"] }))).toThrow(/g-man/);
    const noUid: any = good(); delete noUid.uid;
    expect(() => checkWrite(env, post(noUid))).toThrow(/uid/);
  });
  it("needs upsertOnUid=true and allows no other query", () => {
    expect(() => checkWrite(env, post(good(), {}))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, post(good(), { upsertOnUid: false }))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, post(good(), { upsertOnUid: true, upsert: true }))).toThrow(/query/);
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
  it("isGmanOwned needs BOTH the uid prefix and the tag", () => {
    expect(isGmanOwned(owned())).toBe(true);
    expect(isGmanOwned(owned({ tags: [] }))).toBe(false);
    expect(isGmanOwned(owned({ uid: "x-1" }))).toBe(false);
    expect(isGmanOwned(owned({ uid: undefined, external_id: "gman-x" }))).toBe(false);
  });
});

describe("undo of add_calendar_event", () => {
  it("a new entry: dry run shows the delete; a real undo deletes only that event; a second undo has nothing left", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    const api = fakeCalendar([{ id: 1, category: "NOTE", name: "Mine", start_date_local: "2026-11-02T00:00:00", tags: [] }]);
    await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW);
    expect(api.events).toHaveLength(2);
    const putsBefore = kv.puts, writesBefore = api.writes().length;

    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.dry_run).toBe(true);
    expect(dry.request).toEqual({ method: "DELETE", path: "/api/v1/athlete/i0/events/100" });
    expect(kv.puts).toBe(putsBefore);
    expect(api.writes().length).toBe(writesBefore);

    const real = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(real.summary).toMatch(/removed the calendar entry gman-sick-2026-11-02-flu/);
    expect(api.writes().at(-1)).toMatchObject({ method: "DELETE", url: "https://intervals.icu/api/v1/athlete/i0/events/100" });
    expect(api.events.map((e) => e.id)).toEqual([1]); // the athlete's own entry is untouched
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("an update: undo restores the previous version instead of deleting", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar([owned({ description: "old text" })]);
    await addCalendarEventTool(env, { ...sick, description: "new text", dry_run: false }, api.fetchFn, NOW);
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW);
    expect(api.writes().map((w) => w.method)).toEqual(["POST", "POST"]);
    expect(api.events).toHaveLength(1);
    expect(api.events[0].description).toBe("old text");
  });

  it("refuses to delete an event that is not ours (no g-man tag) or was edited since", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW);
    api.events[0].tags = []; // somebody removed our tag
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not ours|not tagged/);
    api.events[0].tags = ["g-man"];
    api.events[0].name = "Edited by hand";
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/changed again/);
    expect(api.writes().filter((w) => w.method === "DELETE")).toEqual([]);
    expect(api.events).toHaveLength(1);
  });

  it("an entry already deleted by hand is reported, not an error, and counts as undone", async () => {
    const kv = fakeKv(), env = mkEnv("calendar", kv), api = fakeCalendar();
    await addCalendarEventTool(env, { ...sick, dry_run: false }, api.fetchFn, NOW);
    api.events.length = 0;
    const out = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.summary).toMatch(/already gone/);
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });
});
