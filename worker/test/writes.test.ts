// Write guardrails and write tools (issue #54). Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { ALLOWED_WRITES, PartialUndo, WriteRefused, checkWrite, enabledGroups, guardedWrite, logThenWrite, type UndoEntry, type WriteEnv } from "../src/writes";
import { IntervalsError, TimeoutError } from "../src/intervals";
import { registerWriteTools, undoLastWriteTool, updateThresholdTool } from "../src/writetools";
import { fakeUndoLog } from "./fakeUndoLog";

const NOW = new Date("2026-12-03T09:00:00Z");

// An in-memory stand-in for the UndoLog Durable Object that counts writes (see fakeUndoLog.ts).
const fakeKv = fakeUndoLog;

const record = () => ({
  id: 7, types: ["Ride", "VirtualRide"], ftp: 263, indoor_ftp: 257, lthr: 168, max_hr: 190,
  hr_zones: [129, 146, 160, 172, 190], power_zones: [55, 75, 90, 105, 999], w_prime: 20000, updated: "2026-11-01T00:00:00Z",
});
const runRecord = () => ({ id: 8, types: ["Run"], lthr: 170, max_hr: 192, threshold_pace: 3.5, hr_zones: [1, 2, 3] });

// Fake intervals.icu: GET /sport-settings returns the records; PUT merges the body (or does something odd if told to).
function fakeIntervals(opts: { mutate?: (rec: any, body: any) => void; failPut?: number } = {}) {
  const records: any[] = [record(), runRecord()];
  const calls: { method: string; url: string; body?: any }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    if (method === "GET") return new Response(JSON.stringify(records));
    if (opts.failPut) return new Response("no", { status: opts.failPut });
    const type = url.split("/sport-settings/")[1].split("?")[0];
    const rec = records.find((r) => r.types.includes(type))!;
    Object.assign(rec, body);
    opts.mutate?.(rec, body);
    return new Response(JSON.stringify(rec));
  };
  return { fetchFn, calls, records, writes: () => calls.filter((c) => c.method !== "GET") };
}

const mkEnv = (groups: string, kv = fakeKv()): WriteEnv & { UNDO_LOG: any } =>
  ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups, UNDO_LOG: kv as any }) as any;

describe("groups and registration", () => {
  const names = (groups: string | undefined) => {
    const seen: string[] = [];
    registerWriteTools({ registerTool: (n) => void seen.push(n) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups });
    return seen;
  };
  it("registers no write tools when WRITE_GROUPS is empty, missing or has only typos", () => {
    expect(names("")).toEqual([]);
    expect(names(undefined)).toEqual([]);
    expect(names("threshold, writes")).toEqual([]);
  });
  it("registers the threshold tools and undo when thresholds is listed", () => {
    expect(names("thresholds")).toEqual(["update_threshold_settings", "undo_last_write"]);
    expect(names(" Calendar , THRESHOLDS ")).toEqual(["update_threshold_settings", "add_calendar_event", "undo_last_write"]);
  });
  it("another group alone registers only its own tools plus undo (no threshold tool)", () => {
    expect(names("calendar")).toEqual(["add_calendar_event", "undo_last_write"]);
    expect(names("plan")).toEqual(["write_week_plan", "update_planned_session", "remove_planned_session", "undo_last_write"]);
    expect(names("notes")).toEqual(["add_activity_note", "set_activity_feedback", "undo_last_write"]);
  });
  it("registered tools are not read-only and the threshold tool says confirm, dry run and Zwift", () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "thresholds" });
    expect(cfgs.update_threshold_settings.annotations.readOnlyHint).toBe(false);
    expect(cfgs.update_threshold_settings._meta.tier).toBe("confirm");
    expect(cfgs.update_threshold_settings.description).toMatch(/dry_run: true first/);
    expect(cfgs.update_threshold_settings.description).toMatch(/Zwift, Garmin and Strava/);
  });
  // Pins exactly which write groups are switched on in production. Enabling another group must change
  // this line too, so it is always a deliberate, owner-approved PR (issue #57). Enabled so far:
  // thresholds (2 Dec 2026, for the FTP test), calendar (2 Dec 2026), notes (2 Dec 2026, after the RPE/feel scale was confirmed), wellness (2 Dec 2026, scale calibrated from the Intervals screen), plan (2 Dec 2026, after the device-sync test: stepped workouts reach Zwift and Garmin).
  it("the real wrangler.toml enables only the approved write groups", async () => {
    // @ts-ignore: vite's ?raw import gives the file text
    const toml: string = (await import("../wrangler.toml?raw")).default;
    expect(toml).toMatch(/^WRITE_GROUPS = "thresholds,calendar,notes,wellness,plan"$/m);
    expect(toml).not.toMatch(/WRITES_ENABLED/);
  });
  it("works with the real MCP server object (empty = no tools, thresholds = 2 tools)", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const reg = (groups: string) => {
      const server = new McpServer({ name: "t", version: "0" });
      registerWriteTools(server as any, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups });
      return Object.keys((server as any)._registeredTools);
    };
    expect(reg("")).toEqual([]);
    expect(reg("thresholds")).toEqual(["update_threshold_settings", "undo_last_write"]);
  });
  it("enabledGroups parses the list", () => {
    expect([...enabledGroups({ WRITE_GROUPS: "thresholds,plan" })]).toEqual(["thresholds", "plan"]);
  });
});

describe("the ban list and allowlist (every one throws)", () => {
  const env = mkEnv("thresholds,calendar,notes,plan,wellness"); // everything ON: the bans must still hold
  const banned: [string, any][] = [
    ["DELETE activity", { method: "DELETE", path: "activity/i1" }],
    ["DELETE activity (api prefix)", { method: "DELETE", path: "/api/v1/activity/i1" }],
    ["range DELETE events", { method: "DELETE", path: "athlete/i0/events" }],
    ["range PUT events", { method: "PUT", path: "athlete/i0/events", body: { a: 1 } }],
    ["bulk-delete", { method: "PUT", path: "athlete/i0/events/bulk-delete", body: [] }],
    ["DELETE sport-settings", { method: "DELETE", path: "athlete/i0/sport-settings/Ride" }],
    ["POST sport-settings", { method: "POST", path: "athlete/i0/sport-settings", body: { types: ["Ride"] } }],
    ["POST one sport-settings", { method: "POST", path: "athlete/i0/sport-settings/Ride", body: { ftp: 250 } }],
    ["multi PUT sport-settings", { method: "PUT", path: "athlete/i0/sport-settings", body: { ftp: 250 } }],
    ["mark-done", { method: "POST", path: "athlete/i0/events/5/mark-done", body: { a: 1 } }],
    ["apply-plan", { method: "POST", path: "athlete/i0/events/apply-plan", body: { a: 1 } }],
    ["wellness device field (weight)", { method: "PUT", path: "athlete/i0/wellness/2026-12-01", body: { weight: 80 } }],
    ["wellness device field (hrv) mixed with allowed", { method: "PUT", path: "athlete/i0/wellness/2026-12-01", body: { mood: 3, hrv: 50 } }],
    ["wellness DELETE", { method: "DELETE", path: "athlete/i0/wellness/2026-12-01" }],
  ];
  for (const [name, req] of banned) {
    it(`bans ${name}`, async () => {
      expect(() => checkWrite(env, req)).toThrow(WriteRefused);
      let sent = 0;
      await expect(guardedWrite(env, req, async () => { sent++; return new Response("{}"); })).rejects.toThrow(WriteRefused);
      expect(sent).toBe(0);
    });
  }
  it("a wellness write with only allowed fields passes when the wellness group is on, and not when it is off", () => {
    expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/wellness/2026-12-01", body: { mood: 3 } })).not.toThrow();
    expect(() => checkWrite(mkEnv("thresholds"), { method: "PUT", path: "athlete/i0/wellness/2026-12-01", body: { mood: 3 } })).toThrow(/not enabled/);
  });
  it("only sport-settings, the calendar and plan event endpoints the notes endpoints and the wellness endpoint are on the allowlist", () => {
    expect(ALLOWED_WRITES.map((a) => `${a.group} ${a.method}`).sort()).toEqual(["calendar DELETE", "calendar POST", "calendar PUT", "notes POST", "notes PUT", "plan DELETE", "plan POST", "plan PUT", "thresholds PUT", "wellness PUT"]);
  });
  it("refuses other sports, another athlete, odd paths", () => {
    const ok = { method: "PUT" as const, body: { ftp: 250 }, query: { recalcHrZones: false } };
    expect(() => checkWrite(env, { ...ok, path: "athlete/i0/sport-settings/Ride" })).not.toThrow();
    expect(() => checkWrite(env, { ...ok, path: "athlete/i0/sport-settings/Swim" })).toThrow(WriteRefused);
    expect(() => checkWrite(env, { ...ok, path: "athlete/i0/sport-settings/7" })).toThrow(WriteRefused);
    expect(() => checkWrite(env, { ...ok, path: "athlete/other/sport-settings/Ride" })).toThrow(/wrong athlete/);
    expect(() => checkWrite(env, { ...ok, path: "athlete/i0/sport-settings/Ride/../Run" })).toThrow(WriteRefused);
    expect(() => checkWrite(env, { ...ok, path: "athlete/i0/sport-settings/Ride?x=1" })).toThrow(WriteRefused);
  });
  it("refuses fields outside ftp, indoor_ftp, lthr, max_hr, and bad values or query", () => {
    const p = "athlete/i0/sport-settings/Ride";
    for (const field of ["w_prime", "types", "hr_zones", "power_zones", "threshold_pace", "id", "name"]) {
      expect(() => checkWrite(env, { method: "PUT", path: p, body: { ftp: 250, [field]: 1 } })).toThrow(/not allowed/);
    }
    expect(() => checkWrite(env, { method: "PUT", path: p, body: {} })).toThrow(/empty/);
    expect(() => checkWrite(env, { method: "PUT", path: p, body: { ftp: "250" } })).toThrow(WriteRefused);
    expect(() => checkWrite(env, { method: "PUT", path: p, body: { ftp: 250.5 } })).toThrow(WriteRefused);
    expect(() => checkWrite(env, { method: "PUT", path: p, body: { ftp: 250 }, query: { other: 1 } })).toThrow(/query/);
  });
  it("refuses when the group is off (defence in depth)", () => {
    expect(() => checkWrite(mkEnv(""), { method: "PUT", path: "athlete/i0/sport-settings/Ride", body: { ftp: 250 } })).toThrow(/not enabled/);
    expect(() => checkWrite(mkEnv("calendar"), { method: "PUT", path: "athlete/i0/sport-settings/Ride", body: { ftp: 250 } })).toThrow(/not enabled/);
  });
});

describe("update_threshold_settings", () => {
  it("dry run (the default) sends no non-GET request and writes no KV", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    for (const dry_run of [undefined, true]) {
      const r = await updateThresholdTool(env, { sport: "Ride", ftp: 257, indoor_ftp: 262, dry_run }, api.fetchFn, NOW);
      const out = r.structuredContent as any;
      expect(out.dry_run).toBe(true);
      expect(out.sent).toEqual({ ftp: 257, indoor_ftp: 262 });
      expect(out.summary).toBe("Ride: ftp 263→257 W, indoor_ftp 257→262 W (dry run, nothing written)");
      expect(out.request).toEqual({ method: "PUT", path: "/api/v1/athlete/i0/sport-settings/Ride?recalcHrZones=false", body: { ftp: 257, indoor_ftp: 262 } });
      expect(out.reminder).toMatch(/Zwift, Garmin and Strava/);
    }
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
    expect(api.records[0].ftp).toBe(263);
  });

  it("a real write sends only the changed allowed fields, recalcHrZones false for power only", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    const out = (await updateThresholdTool(env, { sport: "Ride", ftp: 257, indoor_ftp: 257, dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({ method: "PUT", url: "https://intervals.icu/api/v1/athlete/i0/sport-settings/Ride?recalcHrZones=false", body: { ftp: 257 } });
    expect(out.sent).toEqual({ ftp: 257 }); // indoor_ftp already 257: not sent
    expect(out.unchanged_fields).toEqual(["indoor_ftp"]);
    expect(out.after.ftp).toBe(257);
    expect(out.unexpected_changes).toEqual([]);
    expect(out.also_covers).toEqual(["VirtualRide"]);
    expect(kv.puts).toBe(1);
    expect(out.summary).toBe("Ride: ftp 263→257 W (written)");
  });

  it("recalcHrZones is true when lthr or max_hr changes, and the zone change is not 'unexpected'", async () => {
    const env = mkEnv("thresholds"), api = fakeIntervals({ mutate: (rec) => { rec.hr_zones = [130, 147, 161, 173, 190]; } });
    const out = (await updateThresholdTool(env, { sport: "Ride", lthr: 172, dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes()[0].url).toContain("recalcHrZones=true");
    expect(api.writes()[0].body).toEqual({ lthr: 172 });
    expect(out.unexpected_changes).toEqual([]);
  });

  it("detects unexpected_changes, and the undo entry keeps the full before-record", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv);
    const api = fakeIntervals({ mutate: (rec) => { rec.w_prime = 1; rec.power_zones = [1, 2, 3]; } });
    const out = (await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.unexpected_changes.map((c: any) => c.field).sort()).toEqual(["power_zones", "w_prime"]);
    expect(out.unexpected_changes.find((c: any) => c.field === "w_prime")).toMatchObject({ before: 20000, after: 1 });
    expect(out.summary).toMatch(/CHECK/);
    const entry = JSON.parse([...kv.store.values()][0]);
    expect(entry.before_record).toEqual(record());
  });

  it("flags a sent value that did not stick", async () => {
    const env = mkEnv("thresholds"), api = fakeIntervals({ mutate: (rec) => { rec.ftp = 999; } });
    const out = (await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.unexpected_changes.map((c: any) => c.field)).toEqual(["ftp"]);
  });

  it("the ±15% guard refuses, per field, in dry run and real runs, with nothing sent", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    for (const dry_run of [true, false]) {
      await expect(updateThresholdTool(env, { sport: "Ride", ftp: 310, dry_run }, api.fetchFn, NOW)).rejects.toThrow(/15%|±15/); // +17.9%
      await expect(updateThresholdTool(env, { sport: "Ride", ftp: 220, dry_run }, api.fetchFn, NOW)).rejects.toThrow(/Refused/); // -16.3%
      await expect(updateThresholdTool(env, { sport: "Ride", ftp: 260, max_hr: 90, dry_run }, api.fetchFn, NOW)).rejects.toThrow(/max_hr/); // one bad field blocks all
    }
    // exactly 15% is allowed
    await expect(updateThresholdTool(env, { sport: "Ride", ftp: 302, dry_run: true }, api.fetchFn, NOW)).resolves.toBeTruthy(); // +14.8%
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
  });

  it("refuses lthr above max_hr, a field with no current value, and an unknown sport record", async () => {
    const env = mkEnv("thresholds"), api = fakeIntervals();
    await expect(updateThresholdTool(env, { sport: "Ride", lthr: 190, max_hr: 185 } as any, api.fetchFn, NOW)).rejects.toThrow(/above max_hr/);
    await expect(updateThresholdTool(env, { sport: "Run", ftp: 250 }, api.fetchFn, NOW)).rejects.toThrow(/no current value/);
    api.records.length = 0;
    await expect(updateThresholdTool(env, { sport: "Ride", ftp: 250 }, api.fetchFn, NOW)).rejects.toThrow(/Could not read/);
  });

  it("refuses to write when the group is off, even if called directly", async () => {
    const api = fakeIntervals();
    await expect(updateThresholdTool(mkEnv(""), { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(api.writes()).toEqual([]);
  });

  it("no write and no log if the undo log (KV) is missing; a failed PUT removes its log entry", async () => {
    const api = fakeIntervals();
    const noKv = { ...mkEnv("thresholds"), UNDO_LOG: undefined } as any;
    await expect(updateThresholdTool(noKv, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log/);
    expect(api.writes()).toEqual([]);
    const kv = fakeKv(), bad = fakeIntervals({ failPut: 500 });
    await expect(updateThresholdTool(mkEnv("thresholds", kv), { sport: "Ride", ftp: 257, dry_run: false }, bad.fetchFn, NOW)).rejects.toThrow(/status 500/);
    expect(kv.store.size).toBe(0);
  });

  it("never puts the API key in a result or log entry", async () => {
    const kv = fakeKv(), api = fakeIntervals();
    const out = await updateThresholdTool(mkEnv("thresholds", kv), { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW);
    expect(JSON.stringify(out) + [...kv.store.values()].join()).not.toMatch(/secret-key|Basic /);
  });
});

describe("no change means no write and no log", () => {
  it("thresholds already at the asked values: no_change, no PUT, no log entry, also on a dry run", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    for (const dry_run of [true, false]) {
      const out = (await updateThresholdTool(env, { sport: "Run", lthr: 170, max_hr: 192, dry_run }, api.fetchFn, NOW)).structuredContent as any;
      expect(out.no_change).toBe(true);
      expect(out.nothing_to_change).toBe(true);
      expect(out.summary).toMatch(/no change needed.*nothing written/);
    }
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
    expect(kv.store.size).toBe(0);
  });
});

describe("the undo log is consistent at once", () => {
  it("write then undo straight away finds the entry (no 'nothing to undo')", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW);
    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.nothing_to_undo).toBeUndefined();
    expect(dry.sent).toEqual({ ftp: 263 });
  });
  it("two writes, then undo: the newest is undone first; undone entries are skipped", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, new Date("2026-12-03T09:00:00Z"));
    await updateThresholdTool(env, { sport: "Run", lthr: 172, dry_run: false }, api.fetchFn, new Date("2026-12-03T09:00:01Z"));
    const first = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(first.sport).toBe("Run");
    const second = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(second.sport).toBe("Ride");
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });
  it("expired entries (older than 30 days) are not offered", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW);
    kv.clock = () => Date.now() + 31 * 24 * 60 * 60 * 1000;
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
  });
  it("a missing undo log binding refuses every write and undo, and nothing is sent", async () => {
    const env = { ...mkEnv("thresholds"), UNDO_LOG: undefined } as any, api = fakeIntervals();
    await expect(updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log is not available, so nothing was written/);
    await expect(undoLastWriteTool(env, {}, api.fetchFn, NOW)).rejects.toThrow(/undo log is not available/);
    expect(api.writes()).toEqual([]);
  });
  it("if the log cannot be saved, nothing is written", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    kv.put = async () => { throw new Error("down"); };
    await expect(updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/could not save the undo log/);
    expect(api.writes()).toEqual([]);
  });
});

describe("undo_last_write", () => {
  it("dry run shows the restore and writes nothing; a real undo restores the previous values", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, lthr: 172, dry_run: false }, api.fetchFn, NOW);
    expect(api.records[0]).toMatchObject({ ftp: 257, lthr: 172 });
    const putsBefore = kv.puts, writesBefore = api.writes().length;

    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(dry.dry_run).toBe(true);
    expect(dry.sent).toEqual({ ftp: 263, lthr: 168 });
    expect(dry.summary).toBe("Undo Ride: ftp 257→263 W, lthr 172→168 bpm (dry run, nothing written)");
    expect(kv.puts).toBe(putsBefore);
    expect(api.writes().length).toBe(writesBefore);

    const real = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.records[0]).toMatchObject({ ftp: 263, lthr: 168 });
    expect(api.writes().at(-1)!.url).toContain("recalcHrZones=true");
    expect(api.writes().at(-1)!.body).toEqual({ ftp: 263, lthr: 168 });
    expect(real.unexpected_changes).toEqual([]);

    // The write is now marked undone: a second undo has nothing left.
    const again = (await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any;
    expect(again.nothing_to_undo).toBe(true);
  });

  it("goes back one write at a time", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, new Date("2026-12-03T09:00:00Z"));
    await updateThresholdTool(env, { sport: "Ride", ftp: 250, dry_run: false }, api.fetchFn, new Date("2026-12-03T10:00:00Z"));
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-03T11:00:00Z"));
    expect(api.records[0].ftp).toBe(257);
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-03T12:00:00Z"));
    expect(api.records[0].ftp).toBe(263);
  });

  it("refuses if the values were changed again since, and when nothing was written", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, NOW)).structuredContent as any).nothing_to_undo).toBe(true);
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW);
    api.records[0].ftp = 255; // athlete edits by hand
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/changed again/);
  });

  it("skips an entry marked not undoable and undoes the newest undoable one before it", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW);
    await kv.put("9999-12-03T00:00:00.000Z-x", JSON.stringify({ tool: "later_tool", time: "t", group: "notes", endpoint: { method: "PUT", path: "x" }, previous: {}, new: {}, undoable: false }));
    const out = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.skipped_non_undoable).toEqual([{ tool: "later_tool", time: "t" }]);
    expect(out.summary).toMatch(/Skipped 1 write\(s\) that cannot be undone: later_tool \(t\)/);
    expect(out.nothing_to_undo).toBeUndefined();
  });

  it("an entry with outcome unknown is still undoable and is not skipped", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = fakeIntervals();
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW);
    const k = [...kv.store.keys()][0];
    kv.store.set(k, JSON.stringify({ ...JSON.parse(kv.store.get(k)!), outcome: "unknown" }));
    const out = (await undoLastWriteTool(env, { dry_run: true }, api.fetchFn, NOW)).structuredContent as any;
    expect(out.skipped_non_undoable).toBeUndefined();
    expect(out.nothing_to_undo).toBeUndefined();
  });

  it("undo log entries carry tool, time, endpoint, previous, new and undoable, with a 30 day TTL", async () => {
    const kv = fakeKv();
    const api = fakeIntervals();
    await updateThresholdTool(mkEnv("thresholds", kv), { sport: "Run", lthr: 172, dry_run: false }, api.fetchFn, NOW);
    const [key, raw] = [...kv.store.entries()][0];
    expect(key.startsWith(NOW.toISOString())).toBe(true); // the key starts with the time, so keys sort by time
    expect(JSON.parse(raw)).toMatchObject({
      tool: "update_threshold_settings", time: NOW.toISOString(), undoable: true, previous: { lthr: 170 }, new: { lthr: 172 },
      endpoint: { method: "PUT", path: "athlete/i0/sport-settings/Run" },
    });
    expect(kv.expires.get(key)! - kv.clock()).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000);
    expect(kv.expires.get(key)! - kv.clock()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
  });

});

// A write that MAY have happened (network failure, timeout) keeps its undo entry, marked outcome "unknown".
describe("an unclear write outcome keeps the undo entry", () => {
  // Like fakeIntervals, but the first PUT is applied (landed) or not, and THEN the connection drops.
  const dropping = (landed: boolean) => {
    const api = fakeIntervals();
    let drop = true;
    const fetchFn = async (url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT" && drop) {
        drop = false;
        if (landed) await api.fetchFn(url, init);
        throw new TypeError("network connection lost");
      }
      return api.fetchFn(url, init);
    };
    return { ...api, fetchFn };
  };

  it("logThenWrite: a network failure keeps the entry as unknown; IntervalsError and WriteRefused drop it", async () => {
    const entry = (): UndoEntry => ({ tool: "add_calendar_event", time: NOW.toISOString(), group: "calendar", endpoint: { method: "POST", path: "x" }, previous: {}, new: {}, undoable: true });
    const kv = fakeKv(), env = mkEnv("calendar", kv);
    await expect(logThenWrite(env, NOW, entry(), async () => { throw new TypeError("fetch failed"); }, "the calendar entry"))
      .rejects.toThrow(/may or may not have gone through.*get_calendar.*undo_last_write can reverse it/);
    expect(kv.store.size).toBe(1);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ tool: "add_calendar_event", outcome: "unknown", undoable: true });
    kv.store.clear();
    await expect(logThenWrite(env, NOW, entry(), async () => { throw new TimeoutError("slow"); }, "the removal")).rejects.toThrow(/^The removal may or may not have gone through \(slow\)\. Check with get_calendar/);
    expect(kv.store.size).toBe(1);
    kv.store.clear();
    await expect(logThenWrite(env, NOW, entry(), async () => { throw new PartialUndo("Undo is only partly done (1 of 2 steps). Run undo_last_write again"); }, "the undo"))
      .rejects.toThrow(/^Undo is only partly done \(1 of 2 steps\)\. Run undo_last_write again$/);
    expect(kv.store.size).toBe(1);
    kv.store.clear();
    await expect(logThenWrite(env, NOW, entry(), async () => { throw new IntervalsError(500, "status 500"); }, "the calendar entry")).rejects.toThrow(/nothing was changed/);
    await expect(logThenWrite(env, NOW, entry(), async () => { throw new WriteRefused("no"); }, "x")).rejects.toThrow(/no/);
    expect(kv.store.size).toBe(0);
  });

  it("thresholds: connection lost after sending keeps the entry; undo then restores the value that did land", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = dropping(true);
    await expect(updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW))
      .rejects.toThrow(/may or may not have gone through.*get_snapshot.*undo_last_write can reverse it/);
    expect(kv.store.size).toBe(1);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ outcome: "unknown", undoable: true, previous: { ftp: 263 }, new: { ftp: 257 } });
    expect(api.records[0].ftp).toBe(257); // it did land
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-03T09:05:00Z"));
    expect(api.records[0].ftp).toBe(263);
  });

  it("thresholds: undo after an unknown write that never landed refuses and changes nothing", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv), api = dropping(false);
    await expect(updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/may or may not/);
    expect(api.records[0].ftp).toBe(263);
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/changed again since|Refused/);
    expect(api.records[0].ftp).toBe(263);
  });

  it("thresholds: an undo refused by intervals.icu keeps only the original entry", async () => {
    const kv = fakeKv(), env = mkEnv("thresholds", kv);
    let refuse = false;
    const api = fakeIntervals();
    const fetchFn = async (url: string, init?: RequestInit) => (refuse && init?.method === "PUT" ? new Response("no", { status: 503 }) : api.fetchFn(url, init));
    await updateThresholdTool(env, { sport: "Ride", ftp: 257, dry_run: false }, fetchFn, NOW);
    refuse = true;
    await expect(undoLastWriteTool(env, { dry_run: false }, fetchFn, new Date("2026-12-03T09:05:00Z")))
      .rejects.toThrow(/^intervals\.icu refused the update \(.*503.*\); nothing was changed$/);
    expect(kv.store.size).toBe(1);
  });

  it("thresholds: an error status still drops the entry", async () => {
    const kv = fakeKv(), bad = fakeIntervals({ failPut: 503 });
    await expect(updateThresholdTool(mkEnv("thresholds", kv), { sport: "Ride", ftp: 257, dry_run: false }, bad.fetchFn, NOW)).rejects.toThrow(/nothing was changed/);
    expect(kv.store.size).toBe(0);
  });
});
