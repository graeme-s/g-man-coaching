// Weekly plan writes (issue #56): write_week_plan, update_planned_session, remove_planned_session, their undo, and planned vs done.
// Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { removePlannedSessionTool, updatePlannedSessionTool, writeWeekPlanTool } from "../src/planwrite";
import { currentWeek, isoWeekLabel, parsePlanUid, weekMonday } from "../src/planweek";
import { getWeeklySummary } from "../src/weekly";
import { WriteRefused, checkWrite, guardedWrite, type WriteEnv } from "../src/writes";
import { registerWriteTools, undoLastWriteTool } from "../src/writetools";

const NOW = new Date("2026-12-02T09:00:00Z"); // Wednesday 2 Dec 2026: week 2026W49 = Mon 30 Nov to Sun 6 Dec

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

// A fake intervals.icu calendar: GET lists events, POST /events/bulk upserts on uid, PUT /events/{id} merges, DELETE /events/{id} removes.
function fakeCalendar(initial: any[] = [], opts: { failGet?: boolean; failBulk?: number; activities?: any[] } = {}) {
  const events: any[] = [...initial];
  let nextId = 100;
  const calls: { method: string; url: string; body?: any }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const u = new URL(url);
    if (method === "GET") {
      if (u.pathname.endsWith("/activities")) return new Response(JSON.stringify(opts.activities ?? []));
      if (opts.failGet) return new Response("x", { status: 500 });
      const q = u.searchParams;
      const cats = q.get("category")?.split(",");
      return new Response(JSON.stringify(events.filter((e) =>
        e.start_date_local.slice(0, 10) >= q.get("oldest")! && e.start_date_local.slice(0, 10) <= q.get("newest")! && (!cats || cats.includes(e.category)))));
    }
    if (method === "POST" && u.pathname.endsWith("/events/bulk")) {
      if (opts.failBulk) return new Response("no", { status: opts.failBulk });
      const out = body.map((b: any) => {
        const at = events.findIndex((e) => e.uid === b.uid);
        if (at >= 0) { events[at] = { ...events[at], ...b }; return events[at]; }
        const e = { id: nextId++, ...b };
        events.push(e);
        return e;
      });
      return new Response(JSON.stringify(out));
    }
    if (method === "PUT") {
      const id = Number(u.pathname.split("/events/")[1]);
      const at = events.findIndex((e) => e.id === id);
      events[at] = { ...events[at], ...body };
      return new Response(JSON.stringify(events[at]));
    }
    if (method === "DELETE") {
      const id = Number(u.pathname.split("/events/")[1]);
      const at = events.findIndex((e) => e.id === id);
      if (at >= 0) events.splice(at, 1);
      return new Response("{}");
    }
    return new Response("?", { status: 400 });
  };
  return { fetchFn, calls, events, writes: () => calls.filter((c) => c.method !== "GET") };
}

const ftpTest = { date: "2026-12-03", kind: "anchor" as const, name: "FTP test", type: "VirtualRide" as const, duration_minutes: 60, indoor: true, description: "Ramp test, easy warm up first." };
const longRide = { date: "2026-12-06", kind: "anchor" as const, name: "Long ride", type: "Ride" as const, duration_minutes: 180 };
const bonus = { date: "2026-12-04", kind: "bonus" as const, name: "Easy spin", type: "VirtualRide" as const, description: "Only if legs feel good." };
const owned = (over: any = {}) => ({
  id: 7, category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", name: "FTP test", type: "VirtualRide",
  uid: "gman-2026W49-thu-ftp-test", external_id: "gman-2026W49-thu-ftp-test", tags: ["g-man"], ...over,
});

describe("week helpers", () => {
  it("works out the ISO week label and its Monday", () => {
    expect(isoWeekLabel("2026-11-30")).toBe("2026W49");
    expect(isoWeekLabel("2025-12-29")).toBe("2026W01"); // the ISO year differs from the calendar year
    expect(isoWeekLabel("2026-12-28")).toBe("2026W53");
    expect(weekMonday("2026W49")).toBe("2026-11-30");
    expect(weekMonday("2026-W49")).toBe("2026-11-30");
    expect(weekMonday("2026W54")).toBeUndefined();
    expect(weekMonday("nonsense")).toBeUndefined();
  });
  it("uses the London date for 'this week' (Sunday night is still the old week, Monday 00:30 BST is the new one)", () => {
    const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
    expect(currentWeek(env, new Date("2026-12-06T23:30:00Z")).label).toBe("2026W49");
    expect(currentWeek(env, new Date("2026-12-07T00:30:00Z")).label).toBe("2026W50");
    expect(currentWeek(env, new Date("2026-06-14T23:30:00Z")).monday).toBe("2026-06-15"); // BST: already Monday in London
  });
  it("parses only well-formed plan uids", () => {
    expect(parsePlanUid("gman-2026W49-thu-ftp-test")).toEqual({ week: "2026W49", day: "thu", slug: "ftp-test", date: "2026-12-03" });
    for (const bad of ["gman-sick-2026-11-02-flu", "gman-2026W49-xyz-a", "gman-2026W49-thu-", "x-2026W49-thu-a", undefined]) expect(parsePlanUid(bad)).toBeUndefined();
  });
});

describe("registration", () => {
  const names = (groups: string | undefined) => {
    const seen: string[] = [];
    registerWriteTools({ registerTool: (n) => void seen.push(n) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups });
    return seen;
  };
  const PLAN_TOOLS = ["write_week_plan", "update_planned_session", "remove_planned_session"];
  it("with the group off no plan tool exists", () => {
    for (const g of [undefined, "", "thresholds", "calendar,notes", "wellness"]) for (const t of PLAN_TOOLS) expect(names(g)).not.toContain(t);
  });
  it("with plan on they are registered with the right tier, not read-only", () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "plan" });
    expect(cfgs.write_week_plan._meta.tier).toBe("confirm");
    expect(cfgs.update_planned_session._meta.tier).toBe("tell");
    expect(cfgs.remove_planned_session._meta.tier).toBe("tell");
    for (const t of PLAN_TOOLS) expect(cfgs[t].annotations.readOnlyHint).toBe(false);
    expect(cfgs.write_week_plan.description).toMatch(/TIER: confirm/);
    expect(cfgs.write_week_plan.description).toMatch(/CURRENT week/);
    expect(cfgs.update_planned_session.description).toMatch(/TIER: tell/);
    expect(cfgs.remove_planned_session.description).toMatch(/TIER: tell/);
  });
  it("the real wrangler.toml does not enable the plan group", async () => {
    // @ts-ignore: vite's ?raw import gives the file text
    const toml: string = (await import("../wrangler.toml?raw")).default;
    const line = toml.match(/^WRITE_GROUPS = "(.*)"$/m);
    expect(line).not.toBeNull();
    expect(line![1].split(",").map((g: string) => g.trim())).not.toContain("plan");
  });
  it("a tool call with the group off is refused by the guard even if called directly", async () => {
    const cal = fakeCalendar();
    await expect(writeWeekPlanTool(mkEnv("calendar"), { sessions: [ftpTest] }, cal.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(cal.writes()).toHaveLength(0);
  });
});

describe("write_week_plan: dry run, week boundary, uid format", () => {
  it("a dry run (the default) sends nothing and writes no KV", async () => {
    const kv = fakeKv(), cal = fakeCalendar();
    const env = mkEnv("plan", kv);
    for (const dry_run of [undefined, true]) {
      const r: any = (await writeWeekPlanTool(env, { sessions: [ftpTest, bonus], dry_run }, cal.fetchFn, NOW)).structuredContent;
      expect(r.dry_run).toBe(true);
      expect(r.first_write_of_week).toBe(true);
      expect(r.tier).toBe("confirm");
      expect(r.will_create).toHaveLength(2);
      expect(r.request.method).toBe("POST");
      expect(r.request.path).toBe("/api/v1/athlete/i0/events/bulk?upsertOnUid=true&updatePlanApplied=false");
      expect(r.summary).toMatch(/dry run, nothing written/);
    }
    expect(cal.writes()).toHaveLength(0);
    expect(kv.puts).toBe(0);
  });

  it("refuses dates outside the current week (the day before, the day after, and a far date), and another week", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    for (const date of ["2026-11-29", "2026-12-07", "2027-01-15"]) {
      await expect(writeWeekPlanTool(env, { sessions: [ftpTest, { ...longRide, date }], dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/outside the current week/);
    }
    for (const week of ["2026W48", "2026W50", "2026-W50"]) {
      await expect(writeWeekPlanTool(env, { week, sessions: [ftpTest], dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/only the current week/);
    }
    await expect(writeWeekPlanTool(env, { week: "2026W49", sessions: [ftpTest] }, cal.fetchFn, NOW)).resolves.toBeTruthy();
    await expect(writeWeekPlanTool(env, { sessions: [{ ...ftpTest, date: "2026-02-31" }] }, cal.fetchFn, NOW)).rejects.toThrow(/real date/);
    expect(cal.writes()).toHaveLength(0);
  });

  it("accepts Monday and Sunday, and follows the clock: on Monday 7 Dec the old week is refused", async () => {
    const env = mkEnv("plan");
    const mon = { ...ftpTest, date: "2026-11-30", name: "Monday spin" };
    await expect(writeWeekPlanTool(env, { sessions: [mon, longRide] }, fakeCalendar().fetchFn, NOW)).resolves.toBeTruthy();
    const nextMonday = new Date("2026-12-07T08:00:00Z");
    await expect(writeWeekPlanTool(env, { sessions: [longRide] }, fakeCalendar().fetchFn, nextMonday)).rejects.toThrow(/outside the current week \(2026W50/);
  });

  it("builds uid gman-<week>-<day>-<slug>, the same external_id and the g-man tag; WORKOUT for anchors, NOTE for bonus", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest, bonus, longRide], dry_run: false }, cal.fetchFn, NOW);
    const posts = cal.writes();
    expect(posts).toHaveLength(1); // the whole week in ONE call
    expect(posts[0].method).toBe("POST");
    expect(posts[0].url).toBe("https://intervals.icu/api/v1/athlete/i0/events/bulk?upsertOnUid=true&updatePlanApplied=false");
    const [a, b, c] = posts[0].body;
    expect(a).toEqual({
      category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", name: "FTP test", description: "Ramp test, easy warm up first.",
      type: "VirtualRide", moving_time: 3600, indoor: true,
      uid: "gman-2026W49-thu-ftp-test", external_id: "gman-2026W49-thu-ftp-test", tags: ["g-man"],
    });
    expect(b.category).toBe("NOTE");
    expect(b.uid).toBe("gman-2026W49-fri-easy-spin");
    expect(b.moving_time).toBeUndefined();
    expect(c.uid).toBe("gman-2026W49-sun-long-ride");
    for (const e of posts[0].body) { expect(e.external_id).toBe(e.uid); expect(e.tags).toContain("g-man"); }
  });

  it("refuses bad sessions: anchor without a type, bonus with a duration, duplicate uid, too long, none, too many", async () => {
    const env = mkEnv("plan"), cal = fakeCalendar();
    const run = (sessions: any[]) => writeWeekPlanTool(env, { sessions }, cal.fetchFn, NOW);
    await expect(run([{ ...ftpTest, type: undefined }])).rejects.toThrow(/needs a type/);
    await expect(run([{ ...bonus, duration_minutes: 30 }])).rejects.toThrow(/note/);
    await expect(run([ftpTest, { ...ftpTest }])).rejects.toThrow(/same uid/);
    await expect(run([{ ...ftpTest, name: "x".repeat(101) }])).rejects.toThrow(/longer than 100/);
    await expect(run([{ ...ftpTest, description: "x".repeat(1001) }])).rejects.toThrow(/longer than 1000/);
    await expect(run([])).rejects.toThrow(/1 to 14/);
    await expect(run(Array.from({ length: 15 }, (_, i) => ({ ...ftpTest, slug: `s${i}` })))).rejects.toThrow(/1 to 14/);
    expect(cal.writes()).toHaveLength(0);
  });

  it("two sessions on one day need different slugs but both work", async () => {
    const cal = fakeCalendar();
    await writeWeekPlanTool(mkEnv("plan"), { sessions: [ftpTest, { ...ftpTest, name: "Evening spin", kind: "bonus", duration_minutes: undefined, indoor: undefined }], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes()[0].body.map((e: any) => e.uid)).toEqual(["gman-2026W49-thu-ftp-test", "gman-2026W49-thu-evening-spin"]);
  });
});

describe("write_week_plan: real write, idempotency, update, ownership", () => {
  it("writes once, logs undo first, and writing the same plan again changes nothing", async () => {
    const kv = fakeKv(), cal = fakeCalendar();
    const env = mkEnv("plan", kv);
    const r: any = (await writeWeekPlanTool(env, { sessions: [ftpTest, longRide], dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(r.dry_run).toBe(false);
    expect(r.event_ids).toEqual([{ uid: "gman-2026W49-thu-ftp-test", id: 100 }, { uid: "gman-2026W49-sun-long-ride", id: 101 }]);
    expect(kv.puts).toBe(1);
    expect(cal.events).toHaveLength(2);
    const again: any = (await writeWeekPlanTool(env, { sessions: [ftpTest, longRide], dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(again.nothing_to_change).toBe(true);
    expect(cal.writes()).toHaveLength(1); // no second POST
    expect(cal.events).toHaveLength(2); // no duplicates
    expect(kv.puts).toBe(1);
  });

  it("an existing week is an update: changes shown, new session added, sessions not in the request left alone", async () => {
    const cal = fakeCalendar([owned(), owned({ id: 8, uid: "gman-2026W49-sun-long-ride", external_id: "gman-2026W49-sun-long-ride", start_date_local: "2026-12-06T00:00:00", name: "Long ride", type: "Ride" })]);
    const env = mkEnv("plan");
    const dry: any = (await writeWeekPlanTool(env, { sessions: [{ ...ftpTest, duration_minutes: 75 }, bonus] }, cal.fetchFn, NOW)).structuredContent;
    expect(dry.is_update).toBe(true);
    expect(dry.first_write_of_week).toBe(false);
    expect(dry.will_create.map((s: any) => s.uid)).toEqual(["gman-2026W49-fri-easy-spin"]);
    expect(dry.will_update).toHaveLength(1);
    expect(dry.will_update[0].changes.map((c: any) => c.field)).toContain("moving_time");
    expect(dry.left_untouched.map((s: any) => s.uid)).toEqual(["gman-2026W49-sun-long-ride"]);
    expect(cal.writes()).toHaveLength(0);
    await writeWeekPlanTool(env, { sessions: [{ ...ftpTest, duration_minutes: 75 }, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events.find((e) => e.uid === "gman-2026W49-sun-long-ride")).toBeTruthy(); // never deleted
    expect(cal.events.find((e) => e.uid === "gman-2026W49-thu-ftp-test").moving_time).toBe(4500);
  });

  it("refuses to overwrite an event that has our uid but not our tag, and writes nothing", async () => {
    const cal = fakeCalendar([owned({ tags: ["mine"] })]);
    await expect(writeWeekPlanTool(mkEnv("plan"), { sessions: [ftpTest, longRide], dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not tagged g-man/);
    expect(cal.writes()).toHaveLength(0);
  });

  it("keeps tags the athlete added by hand when updating", async () => {
    const cal = fakeCalendar([owned({ tags: ["g-man", "key-session"] })]);
    await writeWeekPlanTool(mkEnv("plan"), { sessions: [{ ...ftpTest, duration_minutes: 90 }], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes()[0].body[0].tags).toEqual(["g-man", "key-session"]);
  });

  it("writes nothing when the calendar cannot be read, or the log (KV) is missing, or intervals.icu refuses", async () => {
    const env = mkEnv("plan");
    const bad = fakeCalendar([], { failGet: true });
    await expect(writeWeekPlanTool(env, { sessions: [ftpTest], dry_run: false }, bad.fetchFn, NOW)).rejects.toThrow(/nothing was written/);
    expect(bad.writes()).toHaveLength(0);
    const noKv = fakeCalendar();
    await expect(writeWeekPlanTool({ ...env, OAUTH_KV: undefined }, { sessions: [ftpTest], dry_run: false }, noKv.fetchFn, NOW)).rejects.toThrow(/undo log/);
    expect(noKv.writes()).toHaveLength(0);
    const kv = fakeKv();
    const refused = fakeCalendar([], { failBulk: 422 });
    await expect(writeWeekPlanTool(mkEnv("plan", kv), { sessions: [ftpTest], dry_run: false }, refused.fetchFn, NOW)).rejects.toThrow(/status 422\); nothing was changed/);
    expect(kv.store.size).toBe(0); // the undo record was removed again
  });

  it("reports push_errors from the answer", async () => {
    const cal = fakeCalendar();
    const inner = cal.fetchFn;
    const fetchFn = async (url: string, init?: RequestInit) => {
      const res = await inner(url, init);
      if (init?.method !== "POST") return res;
      const list = (await res.json()) as any[];
      return new Response(JSON.stringify(list.map((e: any) => ({ ...e, push_errors: [{ msg: "no sync" }] }))));
    };
    const r: any = (await writeWeekPlanTool(mkEnv("plan"), { sessions: [ftpTest], dry_run: false }, fetchFn, NOW)).structuredContent;
    expect(r.push_errors).toEqual([{ uid: "gman-2026W49-thu-ftp-test", push_errors: [{ msg: "no sync" }] }]);
  });
});

describe("update_planned_session and remove_planned_session", () => {
  it("moves a session to another day of this week (the uid follows the day), dry run first sends nothing", async () => {
    const cal = fakeCalendar([owned()]);
    const env = mkEnv("plan");
    const dry: any = (await updatePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test", changes: { date: "2026-12-05" } }, cal.fetchFn, NOW)).structuredContent;
    expect(dry.dry_run).toBe(true);
    expect(dry.tier).toBe("tell");
    expect(dry.new_uid).toBe("gman-2026W49-sat-ftp-test");
    expect(cal.writes()).toHaveLength(0);
    const r: any = (await updatePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test", changes: { date: "2026-12-05" }, dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(r.dry_run).toBe(false);
    const put = cal.writes()[0];
    expect(put.method).toBe("PUT");
    expect(put.url).toBe("https://intervals.icu/api/v1/athlete/i0/events/7");
    expect(put.body).toMatchObject({ uid: "gman-2026W49-sat-ftp-test", external_id: "gman-2026W49-sat-ftp-test", start_date_local: "2026-12-05T00:00:00", tags: ["g-man"], category: "WORKOUT" });
    expect(Object.keys(put.body)).not.toContain("id");
  });

  it("refuses a move outside the week, onto an existing uid, or a change with nothing in it", async () => {
    const cal = fakeCalendar([owned(), owned({ id: 8, uid: "gman-2026W49-sat-ftp-test", external_id: "gman-2026W49-sat-ftp-test", start_date_local: "2026-12-05T00:00:00" })]);
    const env = mkEnv("plan");
    const up = (changes: any) => updatePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test", changes, dry_run: false }, cal.fetchFn, NOW);
    await expect(up({ date: "2026-12-07" })).rejects.toThrow(/outside the current week/);
    await expect(up({ date: "2026-12-05" })).rejects.toThrow(/already exists/);
    const none: any = (await up({ name: "FTP test" })).structuredContent;
    expect(none.nothing_to_change).toBe(true);
    expect(cal.writes()).toHaveLength(0);
  });

  it("ownership: only gman- uid AND g-man tag, current week, a real planned session", async () => {
    const mine = owned({ id: 9, uid: "gman-2026W49-wed-no-tag", external_id: "gman-2026W49-wed-no-tag", tags: [], start_date_local: "2026-12-02T00:00:00" });
    const zwift = owned({ id: 10, uid: "zwift-123", external_id: "zwift-123", tags: [], start_date_local: "2026-12-02T00:00:00" });
    const race = { id: 11, category: "RACE_A", start_date_local: "2026-12-04T00:00:00", name: "Race", uid: "gman-2026W49-fri-race", tags: ["g-man"] };
    const cal = fakeCalendar([mine, zwift, race]);
    const env = mkEnv("plan");
    for (const uid of ["gman-2026W49-wed-no-tag", "zwift-123", "", "gman-2026W49-fri-race", "gman-2026W48-mon-old", "gman-sick-2026-11-02-flu", "gman-2026W49-sat-missing"]) {
      await expect(updatePlannedSessionTool(env, { uid, changes: { name: "Hacked" }, dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(WriteRefused);
      await expect(removePlannedSessionTool(env, { uid, dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    }
    expect(cal.writes()).toHaveLength(0);
    expect(cal.events).toHaveLength(3);
  });

  it("removes one session with a single-id DELETE (no query), dry run first sends nothing", async () => {
    const cal = fakeCalendar([owned(), owned({ id: 8, uid: "gman-2026W49-sun-long-ride", external_id: "gman-2026W49-sun-long-ride", start_date_local: "2026-12-06T00:00:00" })]);
    const env = mkEnv("plan");
    const dry: any = (await removePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test" }, cal.fetchFn, NOW)).structuredContent;
    expect(dry.dry_run).toBe(true);
    expect(cal.writes()).toHaveLength(0);
    await removePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test", dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes()).toHaveLength(1);
    expect(cal.writes()[0]).toMatchObject({ method: "DELETE", url: "https://intervals.icu/api/v1/athlete/i0/events/7" });
    expect(cal.events.map((e) => e.id)).toEqual([8]);
  });

  it("a write of the plan group is refused when only the calendar group is on", async () => {
    const cal = fakeCalendar([owned()]);
    await expect(removePlannedSessionTool(mkEnv("calendar"), { uid: "gman-2026W49-thu-ftp-test", dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(cal.writes()).toHaveLength(0);
  });
});

describe("undo", () => {
  it("undoes a new week plan by deleting exactly what it added, and nothing else", async () => {
    const other = { id: 55, category: "WORKOUT", start_date_local: "2026-12-04T00:00:00", name: "Zwift synced", uid: "zwift-1", tags: [] };
    const cal = fakeCalendar([other]);
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(3);
    const dry: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dry.dry_run).toBe(true);
    expect(dry.requests.map((r: any) => r.method)).toEqual(["DELETE", "DELETE"]);
    expect(cal.events).toHaveLength(3);
    const done: any = (await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(done.dry_run).toBe(false);
    expect(cal.events.map((e) => e.id)).toEqual([55]);
    // the next undo has nothing further to undo
    expect(((await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("undoes an update by putting the previous version back, and deletes only what is new", async () => {
    const cal = fakeCalendar([owned({ moving_time: 3600, description: "old text" })]);
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [{ ...ftpTest, name: "FTP test", duration_minutes: 90, description: "new text" }, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(2);
    expect(cal.events[0].moving_time).toBe(5400);
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events.map((e) => e.uid)).toEqual(["gman-2026W49-thu-ftp-test"]); // the added bonus is gone
    expect(cal.events[0].moving_time).toBe(3600); // the changed one is back as it was
    expect(cal.events[0].description).toBe("old text");
  });

  it("undo refuses if a session was changed again since (and sends nothing)", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest], dry_run: false }, cal.fetchFn, NOW);
    cal.events[0].name = "Edited by hand";
    const before = cal.writes().length;
    await expect(undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/changed again/);
    expect(cal.writes()).toHaveLength(before);
  });

  it("undo refuses an event that lost its g-man tag", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest], dry_run: false }, cal.fetchFn, NOW);
    cal.events[0].tags = [];
    await expect(undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not tagged/);
    expect(cal.events).toHaveLength(1);
  });

  it("undoes a move and a removal", async () => {
    const cal = fakeCalendar([owned()]);
    const env = mkEnv("plan");
    await updatePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test", changes: { date: "2026-12-05", name: "FTP test" }, dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events[0].uid).toBe("gman-2026W49-sat-ftp-test");
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events[0]).toMatchObject({ uid: "gman-2026W49-thu-ftp-test", start_date_local: "2026-12-03T00:00:00" });

    await removePlannedSessionTool(env, { uid: "gman-2026W49-thu-ftp-test", dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(0);
    const dry: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dry.requests[0].method).toBe("POST");
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(1);
    expect(cal.events[0]).toMatchObject({ uid: "gman-2026W49-thu-ftp-test", category: "WORKOUT", tags: ["g-man"], name: "FTP test" });
  });
});

describe("the guard (allowlist, bans, field list)", () => {
  const env = mkEnv("plan");
  const good = () => ({
    category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", name: "FTP test", type: "Ride", moving_time: 3600,
    uid: "gman-2026W49-thu-ftp-test", external_id: "gman-2026W49-thu-ftp-test", tags: ["g-man"],
  });
  const bulk = (body: any, query: any = { upsertOnUid: true, updatePlanApplied: false }) => ({ method: "POST" as const, path: "athlete/i0/events/bulk", query, body });

  it("accepts a good bulk and a good single PUT", () => {
    expect(() => checkWrite(env, bulk([good()]))).not.toThrow();
    expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/events/7", body: good() })).not.toThrow();
  });
  it("needs the exact query: upsertOnUid true, updatePlanApplied false, nothing else", () => {
    expect(() => checkWrite(env, bulk([good()], {}))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, bulk([good()], { upsertOnUid: true, updatePlanApplied: true }))).toThrow(/updatePlanApplied/);
    expect(() => checkWrite(env, bulk([good()], { upsertOnUid: true, updatePlanApplied: false, upsert: true }))).toThrow(/query/);
  });
  it("throws on any field outside the allowlist, in any item", () => {
    for (const field of ["workout_doc", "file_contents", "color", "icu_training_load", "hide_from_athlete", "plan_applied", "id"]) {
      expect(() => checkWrite(env, bulk([good(), { ...good(), uid: "gman-2026W49-fri-b", external_id: "gman-2026W49-fri-b", start_date_local: "2026-12-04T00:00:00", [field]: 1 }]))).toThrow(/not allowed/);
      expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/events/7", body: { ...good(), [field]: 1 } })).toThrow(/not allowed/);
    }
  });
  it("throws on a bad category, bad uid, uid not matching its date, missing tag, a list that is not a list or is too long or has duplicates", () => {
    for (const category of ["RACE_A", "PLAN", "SICK", "TARGET"]) expect(() => checkWrite(env, bulk([{ ...good(), category }]))).toThrow(/category/);
    expect(() => checkWrite(env, bulk([{ ...good(), uid: "gman-2026W49-fri-ftp-test", external_id: "gman-2026W49-fri-ftp-test" }]))).toThrow(/match start_date_local/);
    expect(() => checkWrite(env, bulk([{ ...good(), uid: "mine-1", external_id: "mine-1" }]))).toThrow(/uid/);
    expect(() => checkWrite(env, bulk([{ ...good(), external_id: "gman-x" }]))).toThrow(/external_id/);
    expect(() => checkWrite(env, bulk([{ ...good(), tags: ["other"] }]))).toThrow(/g-man/);
    expect(() => checkWrite(env, bulk([{ ...good(), type: "Swim" }]))).toThrow(/type/);
    expect(() => checkWrite(env, bulk([{ ...good(), type: undefined }]))).toThrow(/needs a type/);
    expect(() => checkWrite(env, bulk([{ ...good(), moving_time: 5 }]))).toThrow(/moving_time/);
    expect(() => checkWrite(env, bulk([{ ...good(), category: "NOTE" }]))).toThrow(/NOTE carries no/);
    expect(() => checkWrite(env, bulk(good()))).toThrow(/needs a list/);
    expect(() => checkWrite(env, bulk([]))).toThrow(/1 to 14/);
    expect(() => checkWrite(env, bulk([good(), good()]))).toThrow(/twice/);
    expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/events/7", body: [good()] as any })).toThrow(/single object/);
  });
  it("the banned endpoints still throw and send nothing, with every group on", async () => {
    const all = mkEnv("thresholds,calendar,notes,plan,wellness");
    for (const req of [
      { method: "DELETE", path: "athlete/i0/events" },
      { method: "PUT", path: "athlete/i0/events", body: { a: 1 } },
      { method: "PUT", path: "athlete/i0/events/bulk-delete", body: [{ id: 1 }] },
      { method: "POST", path: "athlete/i0/events/bulk-delete", body: [{ id: 1 }] },
      { method: "POST", path: "athlete/i0/events/7/mark-done", body: { a: 1 } },
      { method: "POST", path: "athlete/i0/events/apply-plan", body: { a: 1 } },
      { method: "DELETE", path: "athlete/i0/events/7", query: { others: true } },
      { method: "DELETE", path: "athlete/i0/events/7", query: { notBefore: "2026-01-01" } },
    ] as any[]) {
      let sent = 0;
      await expect(guardedWrite(all, req, async () => { sent++; return new Response("{}"); })).rejects.toThrow(WriteRefused);
      expect(sent).toBe(0);
    }
  });
  it("a plan DELETE is refused when only the calendar group is on, and a calendar one when only plan is on", () => {
    expect(() => checkWrite(mkEnv("calendar"), { method: "DELETE", path: "athlete/i0/events/7", group: "plan" })).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("plan"), { method: "DELETE", path: "athlete/i0/events/7", group: "calendar" })).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("plan"), { method: "DELETE", path: "athlete/i0/events/7", group: "plan" })).not.toThrow();
  });
});

describe("planned vs done in get_weekly_summary", () => {
  const act = (id: string, type: string, date: string, extra: any = {}) => ({ id, type, name: id, start_date_local: `${date}T18:00:00`, moving_time: 3600, elapsed_time: 3600, ...extra });
  const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
  const week = (acts: any[], events: any[], failEvents = false) => {
    const fetchFn = async (url: string) => {
      if (url.includes("/events?")) return failEvents ? new Response("x", { status: 500 }) : new Response(JSON.stringify(events));
      return new Response(JSON.stringify(acts));
    };
    return getWeeklySummary(env, { weeks: 2 }, NOW, fetchFn) as Promise<any>;
  };
  const planned = (uid: string, date: string, category: string, type?: string, extra: any = {}) =>
    ({ id: 1, uid, external_id: uid, category, type, start_date_local: `${date}T00:00:00`, name: uid, tags: ["g-man"], ...extra });

  it("same day and same sport family is done; anything else is not", async () => {
    const events = [
      planned("gman-2026W49-mon-spin", "2026-11-30", "WORKOUT", "VirtualRide"), // done: Zwift ride Monday
      planned("gman-2026W49-tue-run", "2026-12-01", "WORKOUT", "Run"), // not done: only a ride that day
      planned("gman-2026W49-wed-gym", "2026-12-02", "WORKOUT", "WeightTraining"), // not done: strength under 15 minutes does not count
      planned("gman-2026W49-thu-ride", "2026-12-03", "WORKOUT", "Ride"), // not done yet
      planned("gman-2026W49-fri-easy", "2026-12-04", "NOTE", "Ride"), // bonus, not done
      planned("gman-2026W49-sat-fun", "2026-12-05", "NOTE"), // bonus with no sport: unknown
    ];
    const acts = [
      act("a1", "VirtualRide", "2026-11-30"),
      act("a2", "Ride", "2026-12-01"),
      act("a3", "WeightTraining", "2026-12-02", { moving_time: 600, elapsed_time: 600 }),
      act("a4", "Ride", "2026-11-29"), // the day before: no match for anything
    ];
    const sc = await week(acts, events);
    const p = sc.planned;
    expect(p.week).toBe("2026W49");
    expect(p.anchors_planned).toBe(4);
    expect(p.anchors_done).toBe(1);
    expect(p.bonus_planned).toBe(2);
    expect(p.bonus_done).toBe(0);
    expect(sc.anchors_planned).toBe(4);
    expect(sc.anchors_done).toBe(1);
    const by = Object.fromEntries(p.sessions.map((s: any) => [s.uid, s]));
    expect(by["gman-2026W49-mon-spin"].done).toBe(true);
    expect(by["gman-2026W49-mon-spin"].matched_activity).toMatchObject({ id: "a1", type: "VirtualRide" });
    expect(by["gman-2026W49-tue-run"].done).toBe(false);
    expect(by["gman-2026W49-wed-gym"].done).toBe(false);
    expect(by["gman-2026W49-thu-ride"].done).toBe(false);
    expect(by["gman-2026W49-sat-fun"].done).toBeNull();
    expect(p.sessions.map((s: any) => s.date)).toEqual([...p.sessions.map((s: any) => s.date)].sort());
  });

  it("one activity satisfies one planned session, anchors first; duplicates are left out", async () => {
    const events = [planned("gman-2026W49-mon-bonus", "2026-11-30", "NOTE", "Ride"), planned("gman-2026W49-mon-anchor", "2026-11-30", "WORKOUT", "Ride")];
    const sc = await week([act("a1", "Ride", "2026-11-30")], events);
    const by = Object.fromEntries(sc.planned.sessions.map((s: any) => [s.uid, s]));
    expect(by["gman-2026W49-mon-anchor"].done).toBe(true);
    expect(by["gman-2026W49-mon-bonus"].done).toBe(false);
  });

  it("ignores events that are not ours: no tag, other week, other category, a uid that is not a plan uid", async () => {
    const events = [
      planned("gman-2026W49-mon-a", "2026-11-30", "WORKOUT", "Ride", { tags: [] }),
      planned("gman-2026W48-mon-a", "2026-11-23", "WORKOUT", "Ride"),
      planned("gman-2026W49-tue-a", "2026-12-01", "RACE_A", "Ride"),
      planned("zwift-1", "2026-12-01", "WORKOUT", "Ride", { tags: ["g-man"] }),
    ];
    const sc = await week([], events);
    expect(sc.planned.anchors_planned).toBe(0);
    expect(sc.planned.sessions).toEqual([]);
    expect(sc.planned_unavailable).toBeUndefined();
  });

  it("sets planned_unavailable when the calendar read fails and leaves the rest of the summary alone", async () => {
    const sc = await week([act("a1", "Ride", "2026-12-01")], [], true);
    expect(sc.planned_unavailable).toBe(true);
    expect(sc.planned).toBeUndefined();
    expect(sc.this_week.sessions).toBe(1);
    expect(sc.weeks).toHaveLength(2);
  });
});
