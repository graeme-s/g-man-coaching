// set_wellness_notes (issue #64). Mocked fetch and a fake KV: nothing here ever calls intervals.icu.
import { describe, expect, it } from "vitest";
import { commentPrefix, setWellnessNotesTool } from "../src/wellnesswrite";
import { WELLNESS_WORDS, numberToWord, wordToNumber } from "../src/wellnessscale";
import { WriteRefused, checkWrite, guardedWrite, type WriteEnv } from "../src/writes";
import { registerWriteTools, undoLastWriteTool } from "../src/writetools";
import { fakeUndoLog } from "./fakeUndoLog";

const NOW = new Date("2026-12-02T09:00:00Z"); // 2 Dec, London = UTC in winter

const fakeKv = fakeUndoLog;
const mkEnv = (groups: string, kv = fakeKv()): WriteEnv & { UNDO_LOG: any } =>
  ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups, UNDO_LOG: kv as any }) as any;

// A fake intervals.icu with wellness records keyed by day. The PUT changes only the fields sent (as the spec says).
function fakeApi(records: Record<string, any>, opts: { putStatus?: number; ignorePut?: boolean } = {}) {
  const calls: { method: string; url: string; body?: any }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const day = /\/wellness\/(\d{4}-\d{2}-\d{2})$/.exec(url)?.[1];
    if (!day) return new Response("?", { status: 400 });
    if (method === "GET") return records[day] ? new Response(JSON.stringify(records[day])) : new Response("none", { status: 404 });
    if (method === "PUT") {
      if (opts.putStatus) return new Response("no", { status: opts.putStatus });
      if (!opts.ignorePut) records[day] = { ...(records[day] ?? { id: day }), ...body };
      return new Response(JSON.stringify(records[day]));
    }
    return new Response("?", { status: 400 });
  };
  return { fetchFn, calls, records, writes: () => calls.filter((c) => c.method !== "GET") };
}
// A record with device data that must never be touched.
const day = (over: any = {}) => ({ id: "2026-12-02", weight: 80.1, restingHR: 48, hrv: 71, sleepSecs: 25000, steps: 4000, ...over });

describe("registration", () => {
  const names = (groups: string | undefined) => {
    const seen: string[] = [];
    registerWriteTools({ registerTool: (n) => void seen.push(n) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups });
    return seen;
  };
  it("with the group off no wellness tool is registered", () => {
    for (const g of [undefined, "", "thresholds", "calendar,notes,plan", "wellnes"]) expect(names(g)).not.toContain("set_wellness_notes");
  });
  it("with the group on it is registered, tier tell, and the description carries the safety wording", () => {
    const cfgs: Record<string, any> = {};
    registerWriteTools({ registerTool: (n, c) => void (cfgs[n] = c) }, { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "wellness" });
    expect(cfgs.set_wellness_notes._meta.tier).toBe("tell");
    const d = cfgs.set_wellness_notes.description as string;
    expect(d).not.toMatch(/UNCONFIRMED/);
    expect(d).toMatch(/low \/ avg \/ high \/ extreme/);
    expect(d).toMatch(/great \/ good \/ ok \/ grumpy/);
    expect(d).toMatch(/none \/ niggle \/ poor \/ injured/);
    expect(d).toMatch(/1 is ALWAYS the best option/i);
    expect(d).toMatch(/PRIVATE/);
    expect(d).toMatch(/not in activity notes|NOT in activity notes/);
    expect(d).toMatch(/\[Claude <d Mon>\]/);
    expect(d).toMatch(/up to 7 days back/);
  });
  it("the real wrangler.toml enables the wellness group (calibrated 2 Dec 2026)", async () => {
    // @ts-ignore: vite's ?raw import gives the file text
    const toml: string = (await import("../wrangler.toml?raw")).default;
    const line = toml.match(/^WRITE_GROUPS = "(.*)"$/m);
    expect(line).not.toBeNull();
    expect(line![1].split(",").map((s) => s.trim())).toContain("wellness");
  });
});

describe("the word table", () => {
  it("maps words to numbers per field, case and spacing do not matter", () => {
    expect(wordToNumber("soreness", "avg")).toBe(2);
    expect(wordToNumber("soreness", "Average")).toBe(2);
    expect(wordToNumber("soreness", " HIGH ")).toBe(3);
    expect(wordToNumber("mood", " GREAT ")).toBe(1);
    expect(wordToNumber("motivation", "LOW")).toBe(4);
    expect(wordToNumber("soreness", "grumpy")).toBeUndefined(); // that word belongs to mood
    expect(wordToNumber("soreness", "moderate")).toBeUndefined(); // an old guessed word, gone
    expect(wordToNumber("mood", "extreme")).toBeUndefined();
    expect(numberToWord("fatigue", 2)).toBe("avg");
    expect(numberToWord("fatigue", 9)).toBeUndefined();
    expect(numberToWord("fatigue", 5)).toBeUndefined();
    expect(Object.keys(WELLNESS_WORDS).sort()).toEqual(["fatigue", "injury", "mood", "motivation", "soreness", "stress"]);
  });
  it("motivation is reversed on screen too: extreme is 1 and low is 4", () => {
    expect(wordToNumber("motivation", "extreme")).toBe(1);
    expect(wordToNumber("motivation", "low")).toBe(4);
    expect(numberToWord("motivation", 1)).toBe("extreme");
    expect(numberToWord("motivation", 4)).toBe("low");
  });
  it("the tool sends the mapped numbers and refuses an unknown word without writing", async () => {
    const env = mkEnv("wellness");
    const api = fakeApi({ "2026-12-02": day() });
    await setWellnessNotesTool(env, { date: "2026-12-02", soreness: "avg", fatigue: "high", mood: "great", dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()[0].body).toEqual({ soreness: 2, fatigue: 3, mood: 1 });
    const api2 = fakeApi({});
    await expect(setWellnessNotesTool(env, { date: "2026-12-02", soreness: "awful" }, api2.fetchFn, NOW)).rejects.toThrow(/not a soreness word/);
    expect(api2.calls.length).toBe(0);
  });
});

describe("dry run", () => {
  it("is the default, sends no PUT, writes no KV, and shows raw_today for calibration", async () => {
    const kv = fakeKv();
    const env = mkEnv("wellness", kv);
    const api = fakeApi({ "2026-12-02": day({ soreness: 2, mood: 4, comments: "old note" }) });
    const r = (await setWellnessNotesTool(env, { date: "2026-12-02", soreness: "high", comments: "legs heavy" }, api.fetchFn, NOW)).structuredContent as any;
    expect(r.dry_run).toBe(true);
    expect(api.writes()).toEqual([]);
    expect(kv.puts).toBe(0);
    expect(r.previous).toEqual({ soreness: 2, comments: "old note" });
    expect(r.sent).toEqual({ soreness: 3, comments: "old note\n[Claude 2 Dec] legs heavy" });
    expect(r.raw_today).toMatchObject({ date: "2026-12-02", soreness: 2, mood: 4, comments: "old note" });
    expect(r.scale.calibrated).toMatch(/1 is always the best/);
    expect(r.request.method).toBe("PUT");
    expect(r.request.path).toBe("/api/v1/athlete/i0/wellness/2026-12-02");
    expect(r.summary).toMatch(/dry run, nothing written/);
  });
  it("raw_today for another day is read separately, and its failure is only flagged", async () => {
    const env = mkEnv("wellness");
    const records: any = { "2026-12-01": day({ id: "2026-12-01" }) }; // today has no record: 404 reads as empty
    const api = fakeApi(records);
    const r = (await setWellnessNotesTool(env, { date: "2026-12-01", stress: "low" }, api.fetchFn, NOW)).structuredContent as any;
    expect(r.raw_today).toMatchObject({ date: "2026-12-02", stress: null });
    // today's read fails with a server error: the dry run still works
    const flaky = async (u: string, i?: RequestInit) => (u.endsWith("2026-12-02") ? new Response("x", { status: 500 }) : api.fetchFn(u, i));
    const r2 = (await setWellnessNotesTool(env, { date: "2026-12-01", stress: "low" }, flaky, NOW)).structuredContent as any;
    expect(r2.raw_today_unavailable).toBe(true);
    expect(r2.sent).toEqual({ stress: 1 });
  });
});

describe("the guard: device fields and the allowlist", () => {
  const env = mkEnv("wellness");
  const DEVICE = ["weight", "restingHR", "hrv", "hrvSDNN", "sleepSecs", "sleepScore", "sleepQuality", "avgSleepingHR", "steps", "spO2", "respiration",
    "readiness", "vo2max", "kcalConsumed", "systolic", "diastolic", "bodyFat", "menstrualPhase", "locked", "ctl"];
  for (const f of DEVICE) {
    it(`throws on ${f}, alone or mixed with an allowed field, and sends nothing`, async () => {
      for (const body of [{ [f]: 1 }, { mood: 3, [f]: 1 }]) {
        const req = { method: "PUT" as const, path: "athlete/i0/wellness/2026-12-02", body };
        expect(() => checkWrite(env, req)).toThrow(WriteRefused);
        let sent = 0;
        await expect(guardedWrite(env, req, async () => { sent++; return new Response("{}"); })).rejects.toThrow(WriteRefused);
        expect(sent).toBe(0);
      }
    });
  }
  it("accepts every allowed field, and refuses out-of-range numbers and non-text comments", () => {
    const ok = { soreness: 1, fatigue: 2, stress: 3, mood: 4, motivation: 4, injury: 1, comments: "x" };
    expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/wellness/2026-12-02", body: ok })).not.toThrow();
    for (const bad of [{ mood: 0 }, { mood: 5 }, { motivation: 5 }, { mood: 2.5 }, { mood: "good" }, { comments: 5 }, { comments: "  " }]) {
      expect(() => checkWrite(env, { method: "PUT", path: "athlete/i0/wellness/2026-12-02", body: bad })).toThrow(WriteRefused);
    }
  });
  it("refuses other athletes, bad dates in the path, queries and deletes", () => {
    for (const req of [
      { method: "PUT" as const, path: "athlete/i999/wellness/2026-12-02", body: { mood: 3 } },
      { method: "PUT" as const, path: "athlete/i0/wellness/yesterday", body: { mood: 3 } },
      { method: "PUT" as const, path: "athlete/i0/wellness", body: { mood: 3 } },
      { method: "PUT" as const, path: "athlete/i0/wellness-bulk", body: { mood: 3 } },
      { method: "PUT" as const, path: "athlete/i0/wellness/2026-12-02", body: { mood: 3 }, query: { x: 1 } },
      { method: "DELETE" as const, path: "athlete/i0/wellness/2026-12-02" },
    ]) expect(() => checkWrite(env, req)).toThrow(WriteRefused);
  });
  it("the tool itself throws when the group is off", async () => {
    const api = fakeApi({ "2026-12-02": day() });
    await expect(setWellnessNotesTool(mkEnv("notes"), { date: "2026-12-02", mood: "good" }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    await expect(setWellnessNotesTool(mkEnv("notes"), { date: "2026-12-02", mood: "good", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/not enabled/);
    expect(api.writes()).toEqual([]);
  });
});

describe("date limits (Europe/London)", () => {
  const env = mkEnv("wellness");
  it("accepts today and 7 days back, refuses 8 days back, the future and bad dates", async () => {
    const api = fakeApi({});
    for (const d of ["2026-12-02", "2026-12-01", "2026-11-25"]) {
      const r = (await setWellnessNotesTool(env, { date: d, mood: "good" }, api.fetchFn, NOW)).structuredContent as any;
      expect(r.date).toBe(d);
    }
    for (const d of ["2026-11-24", "2026-12-03", "2027-01-01", "2026-02-31", "12/02/2026", "latest"]) {
      await expect(setWellnessNotesTool(env, { date: d, mood: "good" }, api.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    }
  });
  it("'today' follows London time, not UTC (summer evening)", async () => {
    const late = new Date("2026-06-15T23:30:00Z"); // already 16 June in London (BST)
    const api = fakeApi({});
    await expect(setWellnessNotesTool(env, { date: "2026-06-16", mood: "good" }, api.fetchFn, late)).resolves.toBeDefined();
    await expect(setWellnessNotesTool(env, { date: "2026-06-17", mood: "good" }, api.fetchFn, late)).rejects.toThrow(/future/);
  });
  it("needs at least one field", async () => {
    await expect(setWellnessNotesTool(env, { date: "2026-12-02" }, fakeApi({}).fetchFn, NOW)).rejects.toThrow(/at least one/);
  });
});

describe("comments are appended with the [Claude d Mon] prefix", () => {
  it("prefix format", () => {
    expect(commentPrefix("2026-12-02")).toBe("[Claude 2 Dec]");
    expect(commentPrefix("2026-01-15")).toBe("[Claude 15 Jan]");
  });
  it("the first comment on an empty day is just the prefixed line", async () => {
    const env = mkEnv("wellness");
    const api = fakeApi({ "2026-12-02": day() });
    await setWellnessNotesTool(env, { date: "2026-12-02", comments: "slept badly,\n  kids ill" , dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()[0].body).toEqual({ comments: "[Claude 2 Dec] slept badly, kids ill" });
  });
  it("existing text is kept and the whole merged text is sent; the prefix is the writing date, not the record date", async () => {
    const env = mkEnv("wellness");
    const api = fakeApi({ "2026-12-01": day({ id: "2026-12-01", comments: "my own note\n[Claude 1 Dec] earlier" }) });
    await setWellnessNotesTool(env, { date: "2026-12-01", comments: "work stress", dry_run: false }, api.fetchFn, NOW);
    expect(api.writes()[0].body).toEqual({ comments: "my own note\n[Claude 1 Dec] earlier\n[Claude 2 Dec] work stress" });
  });
  it("the same line twice in a row is not duplicated", async () => {
    const env = mkEnv("wellness");
    const api = fakeApi({ "2026-12-02": day() });
    await setWellnessNotesTool(env, { date: "2026-12-02", comments: "tired", dry_run: false }, api.fetchFn, NOW);
    const r = (await setWellnessNotesTool(env, { date: "2026-12-02", comments: "tired", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(r.nothing_to_change).toBe(true);
    expect(r.no_change).toBe(true);
    expect(api.writes().length).toBe(1);
  });
  it("refuses an empty or over-long comment", async () => {
    const env = mkEnv("wellness");
    const api = fakeApi({});
    await expect(setWellnessNotesTool(env, { date: "2026-12-02", comments: "   " }, api.fetchFn, NOW)).rejects.toThrow(WriteRefused);
    await expect(setWellnessNotesTool(env, { date: "2026-12-02", comments: "x".repeat(1001) }, api.fetchFn, NOW)).rejects.toThrow(WriteRefused);
  });
  it("if the current record cannot be read, nothing is written", async () => {
    const env = mkEnv("wellness");
    const broken = async () => new Response("x", { status: 500 });
    await expect(setWellnessNotesTool(env, { date: "2026-12-02", comments: "hi", dry_run: false }, broken, NOW)).rejects.toThrow(/nothing was written/);
    expect(env.UNDO_LOG.puts).toBe(0);
  });
});

describe("a real write", () => {
  it("sends only changed fields, logs first, never touches device data, and answers with previous, new and a one-line summary", async () => {
    const kv = fakeKv();
    const env = mkEnv("wellness", kv);
    const api = fakeApi({ "2026-12-02": day({ soreness: 1, fatigue: 2 }) });
    const r = (await setWellnessNotesTool(env, { date: "2026-12-02", soreness: "avg", fatigue: "avg", comments: "tight calves", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(api.writes().length).toBe(1);
    expect(api.writes()[0].body).toEqual({ soreness: 2, comments: "[Claude 2 Dec] tight calves" }); // fatigue already 2: not sent
    expect(r.unchanged_fields).toEqual(["fatigue"]);
    expect(r.previous).toEqual({ soreness: 1, comments: null });
    expect(r.previous_words.soreness).toEqual({ number: 1, word: "low" });
    expect(r.new_words.soreness).toEqual({ number: 2, word: "avg" });
    expect(r.summary).toBe("Logged soreness: avg, comment added (can be undone)");
    expect(r.not_applied).toEqual([]);
    expect(kv.puts).toBe(1);
    const entry = JSON.parse([...kv.store.values()][0]);
    expect(entry).toMatchObject({ tool: "set_wellness_notes", group: "wellness", undoable: true, previous: { soreness: 1, comments: null } });
    expect(JSON.stringify(entry)).not.toMatch(/weight|restingHR|hrv/); // only the subjective fields are kept in the log
    expect(api.records["2026-12-02"]).toMatchObject({ weight: 80.1, restingHR: 48, hrv: 71, steps: 4000 });
  });
  it("names the date when it is not today", async () => {
    const env = mkEnv("wellness");
    const api = fakeApi({});
    const r = (await setWellnessNotesTool(env, { date: "2026-11-30", mood: "good", dry_run: false }, api.fetchFn, NOW)).structuredContent as any;
    expect(r.summary).toBe("Logged mood: good for 2026-11-30 (can be undone)");
  });
  it("reports a value that did not stick, and writes nothing and no log when intervals.icu refuses", async () => {
    const env = mkEnv("wellness");
    const r = (await setWellnessNotesTool(env, { date: "2026-12-02", stress: "high", dry_run: false }, fakeApi({ "2026-12-02": day() }, { ignorePut: true }).fetchFn, NOW)).structuredContent as any;
    expect(r.not_applied).toEqual(["stress"]);
    const kv = fakeKv();
    await expect(setWellnessNotesTool(mkEnv("wellness", kv), { date: "2026-12-02", stress: "high", dry_run: false }, fakeApi({ "2026-12-02": day() }, { putStatus: 403 }).fetchFn, NOW)).rejects.toThrow(/nothing was changed/);
    expect(kv.store.size).toBe(0);
  });
  it("without the undo log (KV) nothing is written", async () => {
    const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "wellness" } as any;
    const api = fakeApi({ "2026-12-02": day() });
    await expect(setWellnessNotesTool(env, { date: "2026-12-02", mood: "good", dry_run: false }, api.fetchFn, NOW)).rejects.toThrow(/undo log/);
    expect(api.writes()).toEqual([]);
  });
});

describe("undo", () => {
  async function wrote(records: any, args: any) {
    const kv = fakeKv();
    const env = mkEnv("wellness", kv);
    const api = fakeApi(records);
    await setWellnessNotesTool(env, { dry_run: false, ...args }, api.fetchFn, NOW);
    return { env, api, kv };
  }
  const LATER = new Date("2026-12-02T10:00:00Z");
  it("restores the previous values and the exact previous comment text", async () => {
    const { env, api } = await wrote({ "2026-12-02": day({ soreness: 2, comments: "my note  \nwith spacing" }) }, { date: "2026-12-02", soreness: "high", mood: "good", comments: "legs" });
    expect(api.records["2026-12-02"].comments).toBe("my note  \nwith spacing\n[Claude 2 Dec] legs");
    const dry = (await undoLastWriteTool(env, {}, api.fetchFn, LATER)).structuredContent as any;
    expect(dry.dry_run).toBe(true);
    expect(api.writes().length).toBe(1); // the dry run wrote nothing
    const r = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, LATER)).structuredContent as any;
    expect(r.dry_run).toBe(false);
    expect(api.writes()[1].body).toEqual({ soreness: 2, mood: null, comments: "my note  \nwith spacing" });
    expect(api.records["2026-12-02"]).toMatchObject({ soreness: 2, mood: null, comments: "my note  \nwith spacing", weight: 80.1 });
    // already undone: the next undo finds nothing
    expect(((await undoLastWriteTool(env, {}, api.fetchFn, LATER)).structuredContent as any).nothing_to_undo).toBe(true);
  });
  it("puts comments back to 'not set' when there were none", async () => {
    const { env, api } = await wrote({ "2026-12-02": day() }, { date: "2026-12-02", comments: "hello" });
    await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, LATER);
    expect(api.writes()[1].body).toEqual({ comments: null });
  });
  it("refuses when a number was changed again since", async () => {
    const { env, api } = await wrote({ "2026-12-02": day({ soreness: 2 }) }, { date: "2026-12-02", soreness: "high" });
    api.records["2026-12-02"].soreness = 4; // the athlete changed it by hand
    for (const dry_run of [true, false]) await expect(undoLastWriteTool(env, { dry_run }, api.fetchFn, LATER)).rejects.toThrow(/changed again since/);
    expect(api.writes().length).toBe(1);
    expect(api.records["2026-12-02"].soreness).toBe(4);
  });
  it("refuses when the comments text changed since, even by one character", async () => {
    const { env, api } = await wrote({ "2026-12-02": day({ comments: "mine" }) }, { date: "2026-12-02", comments: "legs" });
    api.records["2026-12-02"].comments += " (edited by hand)";
    await expect(undoLastWriteTool(env, { dry_run: false }, api.fetchFn, LATER)).rejects.toThrow(/comments was changed again/);
    expect(api.writes().length).toBe(1);
    expect(api.records["2026-12-02"].comments).toBe("mine\n[Claude 2 Dec] legs (edited by hand)");
  });
  it("can undo a write older than the 7-day window (the window limits new writes only)", async () => {
    const { env, api } = await wrote({ "2026-11-25": day({ id: "2026-11-25" }) }, { date: "2026-11-25", mood: "good" });
    const r = (await undoLastWriteTool(env, { dry_run: false }, api.fetchFn, new Date("2026-12-20T10:00:00Z"))).structuredContent as any;
    expect(r.dry_run).toBe(false);
    expect(api.writes()[1].body).toEqual({ mood: null });
  });
});
