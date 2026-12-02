// Weekly plan writes (issue #56): write_week_plan, update_planned_session, remove_planned_session, their undo, and planned vs done.
// Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { removePlannedSessionTool, updatePlannedSessionTool, writeWeekPlanTool } from "../src/planwrite";
import { currentWeek, isoWeekLabel, parsePlanKey, weekMonday } from "../src/planweek";
import { liveCalendar } from "./liveCalendar";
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

// The fake calendar behaves like the live one (own UUID uid, end_date_local added, upsertOnUid never matches): see liveCalendar.ts.
const fakeCalendar = (initial: any[] = [], opts: { failGet?: boolean; failBulk?: number; failPutId?: number; failById?: number; activities?: any[] } = {}) =>
  liveCalendar(initial, { ...opts, failPost: opts.failBulk });

const ftpTest = { date: "2026-12-03", kind: "anchor" as const, name: "FTP test", type: "VirtualRide" as const, duration_minutes: 60, indoor: true, description: "Ramp test, easy warm up first." };
const longRide = { date: "2026-12-06", kind: "anchor" as const, name: "Long ride", type: "Ride" as const, duration_minutes: 180 };
const bonus = { date: "2026-12-04", kind: "bonus" as const, name: "Easy spin", type: "VirtualRide" as const, description: "Only if legs feel good." };
// Live-shaped: Intervals' own UUID uid (never our key) and the end_date_local it adds.
const owned = (over: any = {}) => ({
  id: 7, uid: "5d2c6c9a-1b0e-4a43-8f6b-2e7d90a1c3b4", category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", end_date_local: "2026-12-04T00:00:00", name: "FTP test", type: "VirtualRide",
  external_id: "gman-2026W49-thu-ftp-test", tags: ["g-man"], ...over,
});
const K = { thu: "gman-2026W49-thu-ftp-test", sat: "gman-2026W49-sat-ftp-test", sun: "gman-2026W49-sun-long-ride", fri: "gman-2026W49-fri-easy-spin" };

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
  it("parses only well-formed plan keys", () => {
    expect(parsePlanKey("gman-2026W49-thu-ftp-test")).toEqual({ week: "2026W49", day: "thu", slug: "ftp-test", date: "2026-12-03" });
    for (const bad of ["gman-sick-2026-11-02-flu", "gman-2026W49-xyz-a", "gman-2026W49-thu-", "x-2026W49-thu-a", undefined]) expect(parsePlanKey(bad)).toBeUndefined();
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

describe("write_week_plan: dry run, week boundary, key format", () => {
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
      expect(r.request.path).toBe("/api/v1/athlete/i0/events/bulk?upsertOnUid=false&updatePlanApplied=false");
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

  it("new sessions go in ONE bulk POST with upsertOnUid=false: external_id gman-<week>-<day>-<slug> and the g-man tag, NO uid; WORKOUT for anchors, NOTE for bonus", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest, bonus, longRide], dry_run: false }, cal.fetchFn, NOW);
    const posts = cal.writes();
    expect(posts).toHaveLength(1); // the whole (new) week in ONE call
    expect(posts[0].method).toBe("POST");
    expect(posts[0].url).toBe("https://intervals.icu/api/v1/athlete/i0/events/bulk?upsertOnUid=false&updatePlanApplied=false");
    const [a, b, c] = posts[0].body;
    expect(a).toEqual({
      category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", name: "FTP test", description: "Ramp test, easy warm up first.",
      type: "VirtualRide", moving_time: 3600, indoor: true,
      external_id: "gman-2026W49-thu-ftp-test", tags: ["g-man"],
    });
    expect(b.category).toBe("NOTE");
    expect(b.external_id).toBe("gman-2026W49-fri-easy-spin");
    expect(b.moving_time).toBeUndefined();
    expect(c.external_id).toBe("gman-2026W49-sun-long-ride");
    for (const e of posts[0].body) { expect(Object.keys(e)).not.toContain("uid"); expect(e.tags).toContain("g-man"); }
  });

  it("refuses bad sessions: anchor without a type, bonus with a duration, duplicate key, too long, none, too many", async () => {
    const env = mkEnv("plan"), cal = fakeCalendar();
    const run = (sessions: any[]) => writeWeekPlanTool(env, { sessions }, cal.fetchFn, NOW);
    await expect(run([{ ...ftpTest, type: undefined }])).rejects.toThrow(/needs a type/);
    await expect(run([{ ...bonus, duration_minutes: 30 }])).rejects.toThrow(/note/);
    await expect(run([ftpTest, { ...ftpTest }])).rejects.toThrow(/same key/);
    await expect(run([{ ...ftpTest, name: "x".repeat(101) }])).rejects.toThrow(/longer than 100/);
    await expect(run([{ ...ftpTest, description: "x".repeat(1001) }])).rejects.toThrow(/longer than 1000/);
    await expect(run([])).rejects.toThrow(/1 to 14/);
    await expect(run(Array.from({ length: 15 }, (_, i) => ({ ...ftpTest, slug: `s${i}` })))).rejects.toThrow(/1 to 14/);
    expect(cal.writes()).toHaveLength(0);
  });

  it("two sessions on one day need different slugs but both work", async () => {
    const cal = fakeCalendar();
    await writeWeekPlanTool(mkEnv("plan"), { sessions: [ftpTest, { ...ftpTest, name: "Evening spin", kind: "bonus", duration_minutes: undefined, indoor: undefined }], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes()[0].body.map((e: any) => e.external_id)).toEqual(["gman-2026W49-thu-ftp-test", "gman-2026W49-thu-evening-spin"]);
  });
});

describe("write_week_plan: real write, our own upsert, update, ownership", () => {
  it("writes once, logs the undo first and the ids after, and writing the same plan again changes nothing", async () => {
    const kv = fakeKv(), cal = fakeCalendar();
    const env = mkEnv("plan", kv);
    const r: any = (await writeWeekPlanTool(env, { sessions: [ftpTest, longRide], dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(r.dry_run).toBe(false);
    expect(r.event_ids).toEqual([{ key: K.thu, id: 100 }, { key: K.sun, id: 101 }]);
    expect(kv.puts).toBe(2); // the log, then the same entry again with the ids
    expect(kv.store.size).toBe(1);
    expect(JSON.parse([...kv.store.values()][0]).result_ids).toEqual({ keys: { [K.thu]: 100, [K.sun]: 101 } });
    expect(cal.events).toHaveLength(2);
    expect(cal.events[0].uid).not.toBe(K.thu); // Intervals' own UUID
    const again: any = (await writeWeekPlanTool(env, { sessions: [ftpTest, longRide], dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(again.nothing_to_change).toBe(true);
    expect(cal.writes()).toHaveLength(1); // no second POST
    expect(cal.events).toHaveLength(2); // no duplicates
    expect(kv.puts).toBe(2);
  });

  it("an existing week is an update: changed sessions are PUT by id, new ones bulk-POSTed, sessions not in the request left alone, no duplicates", async () => {
    const cal = fakeCalendar([owned(), owned({ id: 8, external_id: K.sun, start_date_local: "2026-12-06T00:00:00", end_date_local: "2026-12-07T00:00:00", name: "Long ride", type: "Ride" })]);
    const env = mkEnv("plan");
    const dry: any = (await writeWeekPlanTool(env, { sessions: [{ ...ftpTest, duration_minutes: 75 }, bonus] }, cal.fetchFn, NOW)).structuredContent;
    expect(dry.is_update).toBe(true);
    expect(dry.first_write_of_week).toBe(false);
    expect(dry.will_create.map((s: any) => s.key)).toEqual([K.fri]);
    expect(dry.will_update).toHaveLength(1);
    expect(dry.will_update[0].key).toBe(K.thu);
    expect(dry.will_update[0].changes.map((c: any) => c.field)).toContain("moving_time");
    expect(dry.left_untouched.map((s: any) => s.key)).toEqual([K.sun]);
    expect(dry.requests.map((r: any) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/v1/athlete/i0/events/bulk?upsertOnUid=false&updatePlanApplied=false", "PUT /api/v1/athlete/i0/events/7",
    ]);
    expect(cal.writes()).toHaveLength(0);
    await writeWeekPlanTool(env, { sessions: [{ ...ftpTest, duration_minutes: 75 }, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes().map((w) => `${w.method} ${w.url.split("/v1/")[1]}`)).toEqual([
      "POST athlete/i0/events/bulk?upsertOnUid=false&updatePlanApplied=false", "PUT athlete/i0/events/7",
    ]);
    expect(cal.writes()[1].body.moving_time).toBe(4500);
    expect(Object.keys(cal.writes()[1].body)).not.toContain("uid");
    expect(cal.events).toHaveLength(3); // thu (changed in place), sun (never deleted), fri (new)
    expect(cal.events.find((e) => e.external_id === K.sun)).toBeTruthy();
    expect(cal.events.find((e) => e.external_id === K.thu).moving_time).toBe(4500);
  });

  it("refuses to overwrite an event that has our key but not our tag, and writes nothing", async () => {
    const cal = fakeCalendar([owned({ tags: ["mine"] })]);
    await expect(writeWeekPlanTool(mkEnv("plan"), { sessions: [ftpTest, longRide], dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not tagged g-man/);
    expect(cal.writes()).toHaveLength(0);
  });

  it("an event whose UID looks like ours but whose external_id is not is not ours and is not matched: a new session is created beside it", async () => {
    const lookalike = owned({ id: 9, external_id: "zwift-77", uid: K.thu, tags: [] });
    const cal = fakeCalendar([lookalike]);
    await writeWeekPlanTool(mkEnv("plan"), { sessions: [ftpTest], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes().map((w) => w.method)).toEqual(["POST"]);
    expect(cal.events.find((e) => e.id === 9)).toEqual(lookalike);
  });

  it("keeps tags the athlete added by hand when updating", async () => {
    const cal = fakeCalendar([owned({ tags: ["g-man", "key-session"] })]);
    await writeWeekPlanTool(mkEnv("plan"), { sessions: [{ ...ftpTest, duration_minutes: 90 }], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes()).toHaveLength(1);
    expect(cal.writes()[0]).toMatchObject({ method: "PUT", url: "https://intervals.icu/api/v1/athlete/i0/events/7" });
    expect(cal.writes()[0].body.tags).toEqual(["g-man", "key-session"]);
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

  it("if a later PUT is refused after earlier steps worked, the log stays, the answer warns, and undo puts back only what was done", async () => {
    const kv = fakeKv(), env = mkEnv("plan", kv);
    const cal = fakeCalendar([owned({ moving_time: 3600 }), owned({ id: 8, external_id: K.sun, start_date_local: "2026-12-06T00:00:00", name: "Long ride", type: "Ride", moving_time: 7200 })], { failPutId: 8 });
    const r: any = (await writeWeekPlanTool(env, {
      sessions: [{ ...ftpTest, duration_minutes: 90 }, { ...longRide, duration_minutes: 240 }, bonus], dry_run: false,
    }, cal.fetchFn, NOW)).structuredContent;
    expect(r.warnings.join()).toMatch(/refused the change to gman-2026W49-sun-long-ride \(status 422\)/);
    expect(kv.store.size).toBe(1);
    expect(cal.events.map((e) => e.moving_time ?? null)).toEqual([5400, 7200, null]);
    const dry: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dry.requests.map((x: any) => `${x.method} ${x.path}`).sort()).toEqual(["DELETE /api/v1/athlete/i0/events/100", "PUT /api/v1/athlete/i0/events/7"]);
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events.map((e) => e.moving_time ?? null)).toEqual([3600, 7200]); // the unsent change was skipped, not an error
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
    expect(r.push_errors).toEqual([{ key: K.thu, push_errors: [{ msg: "no sync" }] }]);
  });
});

describe("update_planned_session and remove_planned_session", () => {
  it("moves a session to another day of this week: PUT by id carries the NEW external_id and no uid; the dry run sends nothing", async () => {
    const cal = fakeCalendar([owned()]);
    const env = mkEnv("plan");
    const dry: any = (await updatePlannedSessionTool(env, { key: K.thu, changes: { date: "2026-12-05" } }, cal.fetchFn, NOW)).structuredContent;
    expect(dry.dry_run).toBe(true);
    expect(dry.tier).toBe("tell");
    expect(dry.new_key).toBe(K.sat);
    expect(dry.request).toMatchObject({ method: "PUT", path: "/api/v1/athlete/i0/events/7" });
    expect(cal.writes()).toHaveLength(0);
    const r: any = (await updatePlannedSessionTool(env, { key: K.thu, changes: { date: "2026-12-05" }, dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(r.dry_run).toBe(false);
    expect(r.warnings).toBeUndefined();
    const put = cal.writes()[0];
    expect(put.method).toBe("PUT");
    expect(put.url).toBe("https://intervals.icu/api/v1/athlete/i0/events/7");
    expect(put.body).toMatchObject({ external_id: K.sat, start_date_local: "2026-12-05T00:00:00", tags: ["g-man"], category: "WORKOUT" });
    expect(Object.keys(put.body)).not.toContain("uid");
    expect(Object.keys(put.body)).not.toContain("id");
    expect(cal.events[0].external_id).toBe(K.sat);
    expect(JSON.parse([...(env.OAUTH_KV as any).store.values()][0]).result_ids).toEqual({ event_id: 7 });
  });

  it("warns when intervals.icu did not keep the new external_id", async () => {
    const cal = fakeCalendar([owned()]);
    const inner = cal.fetchFn;
    const fetchFn = async (url: string, init?: RequestInit) => {
      const res = await inner(url, init);
      if (init?.method !== "PUT") return res;
      return new Response(JSON.stringify({ ...((await res.json()) as any), external_id: K.thu })); // answers with the old key
    };
    const r: any = (await updatePlannedSessionTool(mkEnv("plan"), { key: K.thu, changes: { date: "2026-12-05" }, dry_run: false }, fetchFn, NOW)).structuredContent;
    expect(r.warnings.join()).toMatch(/kept the key gman-2026W49-thu-ftp-test/);
  });

  it("refuses a move outside the week, onto an existing key, or a change with nothing in it", async () => {
    const cal = fakeCalendar([owned(), owned({ id: 8, external_id: K.sat, start_date_local: "2026-12-05T00:00:00" })]);
    const env = mkEnv("plan");
    const up = (changes: any) => updatePlannedSessionTool(env, { key: K.thu, changes, dry_run: false }, cal.fetchFn, NOW);
    await expect(up({ date: "2026-12-07" })).rejects.toThrow(/outside the current week/);
    await expect(up({ date: "2026-12-05" })).rejects.toThrow(/already exists/);
    const none: any = (await up({ name: "FTP test" })).structuredContent;
    expect(none.nothing_to_change).toBe(true);
    expect(cal.writes()).toHaveLength(0);
  });

  it("ownership: only a gman- external_id AND the g-man tag, current week, a real planned session; the uid never counts", async () => {
    const mine = owned({ id: 9, external_id: "gman-2026W49-wed-no-tag", tags: [], start_date_local: "2026-12-02T00:00:00" });
    const zwift = owned({ id: 10, external_id: "zwift-123", uid: "gman-2026W49-wed-zwift", tags: ["g-man"], start_date_local: "2026-12-02T00:00:00" }); // gman- uid + tag, foreign external_id
    const race = { id: 11, category: "RACE_A", start_date_local: "2026-12-04T00:00:00", name: "Race", external_id: "gman-2026W49-fri-race", tags: ["g-man"] };
    const cal = fakeCalendar([mine, zwift, race]);
    const env = mkEnv("plan");
    for (const key of ["gman-2026W49-wed-no-tag", "zwift-123", "gman-2026W49-wed-zwift", "", "gman-2026W49-fri-race", "gman-2026W48-mon-old", "gman-sick-2026-11-02-flu", "gman-2026W49-sat-missing"]) {
      await expect(updatePlannedSessionTool(env, { key, changes: { name: "Hacked" }, dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(WriteRefused);
      await expect(removePlannedSessionTool(env, { key, dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    }
    expect(cal.writes()).toHaveLength(0);
    expect(cal.events).toHaveLength(3);
  });

  it("removes one session with a single-id DELETE (no query), dry run first sends nothing", async () => {
    const cal = fakeCalendar([owned(), owned({ id: 8, external_id: K.sun, start_date_local: "2026-12-06T00:00:00" })]);
    const env = mkEnv("plan");
    const dry: any = (await removePlannedSessionTool(env, { key: K.thu }, cal.fetchFn, NOW)).structuredContent;
    expect(dry.dry_run).toBe(true);
    expect(dry.request).toEqual({ method: "DELETE", path: "/api/v1/athlete/i0/events/7" });
    expect(cal.writes()).toHaveLength(0);
    await removePlannedSessionTool(env, { key: K.thu, dry_run: false }, cal.fetchFn, NOW);
    expect(cal.writes()).toHaveLength(1);
    expect(cal.writes()[0]).toMatchObject({ method: "DELETE", url: "https://intervals.icu/api/v1/athlete/i0/events/7" });
    expect(cal.events.map((e) => e.id)).toEqual([8]);
  });

  it("the tool inputs are named `key` (not uid)", async () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "plan" });
    for (const t of ["update_planned_session", "remove_planned_session"]) {
      expect(Object.keys(cfgs[t].inputSchema)).toContain("key");
      expect(Object.keys(cfgs[t].inputSchema)).not.toContain("uid");
    }
    expect(cfgs.update_planned_session.description).toMatch(/`key`/);
  });

  it("a write of the plan group is refused when only the calendar group is on", async () => {
    const cal = fakeCalendar([owned()]);
    await expect(removePlannedSessionTool(mkEnv("calendar"), { key: K.thu, dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(cal.writes()).toHaveLength(0);
  });
});

describe("undo", () => {
  it("undoes a new week plan by the logged ids (GET by id, DELETE by id), deleting exactly what it added, and nothing else", async () => {
    const other = { id: 55, category: "WORKOUT", start_date_local: "2026-12-04T00:00:00", name: "Zwift synced", uid: "zwift-1", tags: [] };
    const cal = fakeCalendar([other]);
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(3);
    const dry: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dry.dry_run).toBe(true);
    expect(dry.requests.map((r: any) => `${r.method} ${r.path}`)).toEqual(["DELETE /api/v1/athlete/i0/events/100", "DELETE /api/v1/athlete/i0/events/101"]);
    expect(cal.calls.filter((c) => c.method === "GET" && /events\/\d+$/.test(c.url))).toHaveLength(2);
    expect(cal.events).toHaveLength(3);
    const done: any = (await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(done.dry_run).toBe(false);
    expect(cal.events.map((e) => e.id)).toEqual([55]);
    // the next undo has nothing further to undo
    expect(((await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("a log entry WITHOUT ids (the id save failed) is found again by external_id on the day", async () => {
    const kv = fakeKv(), env = mkEnv("plan", kv);
    const realPut = kv.put.bind(kv);
    let n = 0;
    kv.put = async (k: string, v: string) => { if (++n === 2) throw new Error("kv down"); return realPut(k, v); };
    const cal = fakeCalendar();
    await writeWeekPlanTool(env, { sessions: [ftpTest, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(JSON.parse([...kv.store.values()][0]).result_ids).toBeUndefined();
    const dry: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dry.requests.map((r: any) => r.method)).toEqual(["DELETE", "DELETE"]);
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(0);
  });

  it("undoes an update by putting the previous version back (PUT by id), and deletes only what is new", async () => {
    const cal = fakeCalendar([owned({ moving_time: 3600, description: "old text" })]);
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [{ ...ftpTest, name: "FTP test", duration_minutes: 90, description: "new text" }, bonus], dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(2);
    expect(cal.events[0].moving_time).toBe(5400);
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events.map((e) => e.external_id)).toEqual([K.thu]); // the added bonus is gone
    expect(cal.events[0].moving_time).toBe(3600); // the changed one is back as it was
    expect(cal.events[0].description).toBe("old text");
    const restore = cal.writes().filter((w) => w.method === "PUT").at(-1)!;
    expect(restore.url).toBe("https://intervals.icu/api/v1/athlete/i0/events/7");
    expect(Object.keys(restore.body)).not.toContain("uid");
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

  it("undo refuses an event that lost its g-man tag or its gman- external_id", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest], dry_run: false }, cal.fetchFn, NOW);
    cal.events[0].tags = [];
    await expect(undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not tagged/);
    cal.events[0].tags = ["g-man"];
    cal.events[0].external_id = "zwift-1";
    await expect(undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).rejects.toThrow(/not tagged|not ours/);
    expect(cal.events).toHaveLength(1);
  });

  it("'gone' only for a 404: a failing read is an error, a 404 is 'already gone' and counts as undone", async () => {
    const cal = fakeCalendar();
    const env = mkEnv("plan");
    await writeWeekPlanTool(env, { sessions: [ftpTest], dry_run: false }, cal.fetchFn, NOW);
    const broken = fakeCalendar(cal.events, { failById: 500 });
    await expect(undoLastWriteTool(env, {}, broken.fetchFn, NOW)).rejects.toThrow(/Could not read the calendar/);
    cal.events.length = 0;
    const out: any = (await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW)).structuredContent;
    expect(out.summary).toMatch(/already gone/);
    expect(((await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });

  it("undoes a move (PUT the old key and day back by id) and a removal (bulk POST of one, upsertOnUid=false)", async () => {
    const cal = fakeCalendar([owned()]);
    const env = mkEnv("plan");
    await updatePlannedSessionTool(env, { key: K.thu, changes: { date: "2026-12-05", name: "FTP test" }, dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events[0].external_id).toBe(K.sat);
    const dryMove: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dryMove.requests).toEqual([expect.objectContaining({ method: "PUT", path: "/api/v1/athlete/i0/events/7" })]);
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events[0]).toMatchObject({ external_id: K.thu, start_date_local: "2026-12-03T00:00:00" });
    expect(Object.keys(cal.writes().at(-1)!.body)).not.toContain("uid");

    await removePlannedSessionTool(env, { key: K.thu, dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(0);
    const dry: any = (await undoLastWriteTool(env, {}, cal.fetchFn, NOW)).structuredContent;
    expect(dry.requests[0]).toMatchObject({ method: "POST", path: "/api/v1/athlete/i0/events/bulk?upsertOnUid=false&updatePlanApplied=false" });
    await undoLastWriteTool(env, { dry_run: false }, cal.fetchFn, NOW);
    expect(cal.events).toHaveLength(1);
    expect(cal.events[0]).toMatchObject({ external_id: K.thu, category: "WORKOUT", tags: ["g-man"], name: "FTP test" });
  });
});

describe("the guard (allowlist, bans, field list)", () => {
  const env = mkEnv("plan");
  const good = () => ({
    category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", name: "FTP test", type: "Ride", moving_time: 3600,
    external_id: "gman-2026W49-thu-ftp-test", tags: ["g-man"],
  });
  const bulk = (body: any, query: any = { upsertOnUid: false, updatePlanApplied: false }) => ({ method: "POST" as const, path: "athlete/i0/events/bulk", query, body });
  const put = (body: any) => ({ method: "PUT" as const, path: "athlete/i0/events/7", body, group: "plan" as const });

  it("accepts a good bulk and a good single PUT", () => {
    expect(() => checkWrite(env, bulk([good()]))).not.toThrow();
    expect(() => checkWrite(env, put(good()))).not.toThrow();
  });
  it("needs the exact query: upsertOnUid false, updatePlanApplied false, nothing else", () => {
    expect(() => checkWrite(env, bulk([good()], {}))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, bulk([good()], { upsertOnUid: true, updatePlanApplied: false }))).toThrow(/upsertOnUid/);
    expect(() => checkWrite(env, bulk([good()], { upsertOnUid: false, updatePlanApplied: true }))).toThrow(/updatePlanApplied/);
    expect(() => checkWrite(env, bulk([good()], { upsertOnUid: false, updatePlanApplied: false, upsert: true }))).toThrow(/query/);
  });
  it("throws on any field outside the allowlist, in any item", () => {
    for (const field of ["workout_doc", "file_contents", "color", "icu_training_load", "hide_from_athlete", "plan_applied", "id"]) {
      expect(() => checkWrite(env, bulk([good(), { ...good(), external_id: "gman-2026W49-fri-b", start_date_local: "2026-12-04T00:00:00", [field]: 1 }]))).toThrow(/not allowed/);
      expect(() => checkWrite(env, put({ ...good(), [field]: 1 }))).toThrow(/not allowed/);
    }
  });
  it("REFUSES a uid in any item or PUT, and a body without a plan-shaped external_id or without the tag", () => {
    for (const uid of ["gman-2026W49-thu-ftp-test", "9f3260a0-aa28-4c7a-8d42-77f21a1435be"]) {
      expect(() => checkWrite(env, bulk([{ ...good(), uid }]))).toThrow(/uid/);
      expect(() => checkWrite(env, bulk([good(), { ...good(), external_id: "gman-2026W49-fri-b", start_date_local: "2026-12-04T00:00:00", uid }]))).toThrow(/uid/);
      expect(() => checkWrite(env, put({ ...good(), uid }))).toThrow(/uid/);
    }
    const noKey: any = good(); delete noKey.external_id;
    expect(() => checkWrite(env, bulk([noKey]))).toThrow(/external_id/);
    expect(() => checkWrite(env, bulk([{ ...good(), external_id: "mine-1" }]))).toThrow(/external_id/);
    expect(() => checkWrite(env, bulk([{ ...good(), external_id: "gman-sick-2026-11-02-flu" }]))).toThrow(/external_id/); // a calendar key is not a plan key
    expect(() => checkWrite(env, bulk([{ ...good(), tags: [] }]))).toThrow(/g-man/);
    expect(() => checkWrite(env, put({ ...good(), tags: ["other"] }))).toThrow(/g-man/);
  });
  it("throws on a bad category, a key not matching its date, a list that is not a list or is too long or has duplicates", () => {
    for (const category of ["RACE_A", "PLAN", "SICK", "TARGET"]) expect(() => checkWrite(env, bulk([{ ...good(), category }]))).toThrow(/category/);
    expect(() => checkWrite(env, bulk([{ ...good(), external_id: "gman-2026W49-fri-ftp-test" }]))).toThrow(/match start_date_local/);
    expect(() => checkWrite(env, bulk([{ ...good(), external_id: "gman-2026W48-thu-ftp-test" }]))).toThrow(/match start_date_local/);
    expect(() => checkWrite(env, bulk([{ ...good(), type: "Swim" }]))).toThrow(/type/);
    expect(() => checkWrite(env, bulk([{ ...good(), type: undefined }]))).toThrow(/needs a type/);
    expect(() => checkWrite(env, bulk([{ ...good(), moving_time: 5 }]))).toThrow(/moving_time/);
    expect(() => checkWrite(env, bulk([{ ...good(), category: "NOTE" }]))).toThrow(/NOTE carries no/);
    expect(() => checkWrite(env, bulk(good()))).toThrow(/needs a list/);
    expect(() => checkWrite(env, bulk([]))).toThrow(/1 to 14/);
    expect(() => checkWrite(env, bulk([good(), good()]))).toThrow(/twice/);
    expect(() => checkWrite(env, put([good()] as any))).toThrow(/single object/);
  });
  it("the banned endpoints still throw and send nothing, with every group on (range delete, bulk-delete, mark-done, apply-plan)", async () => {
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
  it("a plan DELETE or PUT is refused when only the calendar group is on, and a calendar one when only plan is on", () => {
    expect(() => checkWrite(mkEnv("calendar"), { method: "DELETE", path: "athlete/i0/events/7", group: "plan" })).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("calendar"), put(good()))).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("plan"), { method: "DELETE", path: "athlete/i0/events/7", group: "calendar" })).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("plan"), { method: "DELETE", path: "athlete/i0/events/7", group: "plan" })).not.toThrow();
  });
});

describe("planned vs done in get_weekly_summary (matched on external_id + tag; the uid is ignored)", () => {
  const act = (id: string, type: string, date: string, extra: any = {}) => ({ id, type, name: id, start_date_local: `${date}T18:00:00`, moving_time: 3600, elapsed_time: 3600, ...extra });
  const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
  const week = (acts: any[], events: any[], failEvents = false) => {
    const fetchFn = async (url: string) => {
      if (url.includes("/events?")) return failEvents ? new Response("x", { status: 500 }) : new Response(JSON.stringify(events));
      return new Response(JSON.stringify(acts));
    };
    return getWeeklySummary(env, { weeks: 2 }, NOW, fetchFn) as Promise<any>;
  };
  // live-shaped: the uid is Intervals' own UUID
  const planned = (key: string, date: string, category: string, type?: string, extra: any = {}) =>
    ({ id: 1, uid: `0000-${key}`.replace("gman-", "uuid-"), external_id: key, category, type, start_date_local: `${date}T00:00:00`, end_date_local: `${date}T00:00:00`, name: key, tags: ["g-man"], ...extra });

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
    const by = Object.fromEntries(p.sessions.map((s: any) => [s.key, s]));
    expect(by["gman-2026W49-mon-spin"].done).toBe(true);
    expect(by["gman-2026W49-mon-spin"].uid).toMatch(/uuid-/); // additive: the opaque uid is still shown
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
    const by = Object.fromEntries(sc.planned.sessions.map((s: any) => [s.key, s]));
    expect(by["gman-2026W49-mon-anchor"].done).toBe(true);
    expect(by["gman-2026W49-mon-bonus"].done).toBe(false);
  });

  it("ignores events that are not ours: no tag, other week, other category, an external_id that is not a plan key, a gman- uid with a foreign external_id", async () => {
    const events = [
      planned("gman-2026W49-mon-a", "2026-11-30", "WORKOUT", "Ride", { tags: [] }),
      planned("gman-2026W48-mon-a", "2026-11-23", "WORKOUT", "Ride"),
      planned("gman-2026W49-tue-a", "2026-12-01", "RACE_A", "Ride"),
      planned("zwift-1", "2026-12-01", "WORKOUT", "Ride", { tags: ["g-man"] }),
      planned("zwift-2", "2026-12-01", "WORKOUT", "Ride", { tags: ["g-man"], uid: "gman-2026W49-tue-fake" }),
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
