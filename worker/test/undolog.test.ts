// The REAL UndoLog Durable Object (src/undolog.ts), running under the Workers test pool through the bindings in wrangler.toml.
// Everything else in the write tests uses the in-memory fake (fakeUndoLog.ts); this file proves the real class behaves the same.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { UNDO_LOG_NAME, type UndoEntry, type UndoLogApi, type WriteEnv } from "../src/writes";
import { undoLastWriteTool, updateThresholdTool } from "../src/writetools";

const entry = (over: Partial<UndoEntry> = {}): UndoEntry => ({
  tool: "update_threshold_settings", time: "2027-01-01T00:00:00.000Z", group: "thresholds",
  endpoint: { method: "PUT", path: "athlete/i0/sport-settings/Run" }, previous: { lthr: 170 }, new: { lthr: 172 }, undoable: true, ...over,
});
const ns = (env as any).UNDO_LOG as DurableObjectNamespace;
// A fresh log per test (its own name), so tests never see each other's rows.
const logNamed = (name: string) => ns.get(ns.idFromName(name)) as unknown as UndoLogApi;

describe("UndoLog (real Durable Object)", () => {
  it("is bound in wrangler.toml under the name the code uses", () => {
    expect(ns).toBeDefined();
    expect(UNDO_LOG_NAME).toBe("undo");
  });

  it("put then get, update and delete see each other at once", async () => {
    const log = logNamed("t1");
    await log.put("2027-01-01T00:00:00.000Z-aaaa", entry());
    expect(await log.get("2027-01-01T00:00:00.000Z-aaaa")).toMatchObject({ tool: "update_threshold_settings", new: { lthr: 172 } });
    await log.update("2027-01-01T00:00:00.000Z-aaaa", entry({ result_ids: { event_id: 5 } }));
    expect((await log.get("2027-01-01T00:00:00.000Z-aaaa"))!.result_ids).toEqual({ event_id: 5 });
    await log.delete("2027-01-01T00:00:00.000Z-aaaa");
    expect(await log.get("2027-01-01T00:00:00.000Z-aaaa")).toBeNull();
  });

  it("latest is newest first, skips undone entries and respects the limit", async () => {
    const log = logNamed("t2");
    await log.put("2027-01-01T00:00:01.000Z-a", entry({ tool: "one" }));
    await log.put("2027-01-01T00:00:03.000Z-b", entry({ tool: "three" }));
    await log.put("2027-01-01T00:00:02.000Z-c", entry({ tool: "two" }));
    expect((await log.latest(10)).map((e) => e.entry.tool)).toEqual(["three", "two", "one"]);
    expect((await log.latest(2)).map((e) => e.entry.tool)).toEqual(["three", "two"]);
    await log.update("2027-01-01T00:00:03.000Z-b", entry({ tool: "three", undone_at: "2027-01-02T00:00:00.000Z" }));
    expect((await log.latest(10)).map((e) => e.entry.tool)).toEqual(["two", "one"]);
  });

  it("two writes in the same millisecond: the one written last comes first, whatever the random suffix", async () => {
    const log = logNamed("t-tie");
    // "zzzz" sorts after "aaaa", so ordering by the whole key would wrongly put the first write first.
    await log.put("2027-01-01T00:00:05.000Z-zzzz", entry({ tool: "first" }));
    await log.put("2027-01-01T00:00:05.000Z-aaaa", entry({ tool: "second" }));
    expect((await log.latest(10)).map((e) => e.entry.tool)).toEqual(["second", "first"]);
    // Updating the older one (e.g. adding its event id) must not make it newer.
    await log.update("2027-01-01T00:00:05.000Z-zzzz", entry({ tool: "first", result_ids: { event_id: 1 } }));
    expect((await log.latest(10)).map((e) => e.entry.tool)).toEqual(["second", "first"]);
  });

  it("the test fake orders same-millisecond writes the same way", async () => {
    const { fakeUndoLog } = await import("./fakeUndoLog");
    const log = fakeUndoLog();
    await log.put("2027-01-01T00:00:05.000Z-zzzz", entry({ tool: "first" }));
    await log.put("2027-01-01T00:00:05.000Z-aaaa", entry({ tool: "second" }));
    await log.put("2027-01-01T00:00:04.000Z-mmmm", entry({ tool: "older" }));
    await log.update("2027-01-01T00:00:05.000Z-zzzz", entry({ tool: "first", result_ids: { event_id: 1 } }));
    expect((await log.latest(10)).map((e) => e.entry.tool)).toEqual(["second", "first", "older"]);
  });

  it("expired rows are not returned, and the next put removes them", async () => {
    const id = ns.idFromName("t3");
    const log = ns.get(id) as unknown as UndoLogApi;
    await log.put("2027-01-01T00:00:01.000Z-old", entry({ tool: "old" }));
    await log.put("2027-01-01T00:00:02.000Z-new", entry({ tool: "new" }));
    // Pretend the first one was saved 31 days ago.
    await (runInDurableObject as any)(ns.get(id), async (_obj: any, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE undo SET expires = ? WHERE key = ?", Date.now() - 1000, "2027-01-01T00:00:01.000Z-old");
    });
    expect(await log.get("2027-01-01T00:00:01.000Z-old")).toBeNull();
    expect((await log.latest(10)).map((e) => e.entry.tool)).toEqual(["new"]);
    await log.put("2027-01-01T00:00:03.000Z-x", entry({ tool: "x" }));
    const rows: unknown = await (runInDurableObject as any)(ns.get(id), async (_obj: any, state: DurableObjectState) =>
      state.storage.sql.exec("SELECT key FROM undo ORDER BY key").toArray().map((r: any) => String(r.key)));
    expect(rows).toEqual(["2027-01-01T00:00:02.000Z-new", "2027-01-01T00:00:03.000Z-x"]);
  });

  it("the write tools work end to end against the real log: write, then undo straight away finds it", async () => {
    const records = [{ id: 8, types: ["Run"], lthr: 170, max_hr: 192, threshold_pace: 3.5, hr_zones: [1, 2, 3] }];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify(records));
      Object.assign(records[0], JSON.parse(init!.body as string));
      return new Response(JSON.stringify(records[0]));
    };
    const wenv = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "thresholds", UNDO_LOG: ns } as WriteEnv;
    const t = new Date("2030-01-01T00:00:00Z"); // far in the future, so this entry is the newest in the shared log
    await updateThresholdTool(wenv, { sport: "Run", lthr: 172, dry_run: false }, fetchFn, t);
    const dry = (await undoLastWriteTool(wenv, {}, fetchFn, t)).structuredContent as any;
    expect(dry.nothing_to_undo).toBeUndefined();
    expect(dry.sent).toEqual({ lthr: 170 });
    await undoLastWriteTool(wenv, { dry_run: false }, fetchFn, t);
    expect(records[0].lthr).toBe(170);
    expect(((await undoLastWriteTool(wenv, {}, fetchFn, t)).structuredContent as any).nothing_to_undo).toBe(true);
  });
});
