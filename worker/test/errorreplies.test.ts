// The exact error replies a client sees, through the real MCP server and client: text and isError.
// Read tools answer "Error: <message>"; write tools throw and the MCP SDK turns the message into the reply (no prefix).
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newMcpServer, registerReadTools } from "../src/mcp";
import { registerWriteTools } from "../src/writetools";
import { fakeUndoLog } from "./fakeUndoLog";
import pkg from "../package.json";

afterEach(() => vi.unstubAllGlobals());

async function connect(setup: (server: ReturnType<typeof newMcpServer>) => void) {
  const server = newMcpServer();
  setup(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const reply = async (client: Client, name: string, args: Record<string, unknown>) => {
  const res: any = await client.callTool({ name, arguments: args });
  return { isError: res.isError, text: res.content[0].text as string, structured: res.structuredContent };
};

const zwift = { id: "i100", icu_athlete_id: "i0", name: "Ride", type: "VirtualRide", source: "ZWIFT", start_date_local: "2026-12-02T18:00:00", icu_rpe: 6, feel: 3 };

describe("read tool failure", () => {
  const env: any = { INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", TIMEZONE: "Europe/Paris" };
  it("an intervals.icu error is 'Error: <message>' with isError, no structured content", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
    const client = await connect((s) => registerReadTools(s, env));
    const r = await reply(client, "get_activity", { id: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Error: intervals\.icu returned 404/);
    expect(r.text).not.toContain("secret-key");
    expect(r.structured).toBeUndefined();
  });
  it("a network failure is 'Error: <message>' with isError", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("connection lost"); });
    const client = await connect((s) => registerReadTools(s, env));
    expect(await reply(client, "get_activity", { id: "i1" })).toMatchObject({ isError: true, text: "Error: connection lost" });
  });
});

describe("write tool failures (the SDK formats what the tool throws)", () => {
  const mkEnv = (kv = fakeUndoLog()) => ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: "notes,thresholds", UNDO_LOG: kv as any }) as any;
  const api = (opts: { putStatus?: number; putThrows?: boolean } = {}) => async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && /\/activity\/i100$/.test(url.split("?")[0])) return new Response(JSON.stringify(zwift));
    if (method === "GET" && /sport-settings/.test(url)) return new Response(JSON.stringify([{ id: 1, types: ["Ride"], ftp: 200 }]));
    if (method === "PUT" && opts.putThrows) throw new TypeError("connection lost after sending");
    if (method === "PUT" && opts.putStatus) return new Response("Unprocessable", { status: opts.putStatus });
    return new Response("?", { status: 400 });
  };

  it("WriteRefused: its message, isError, no prefix", async () => {
    const client = await connect((s) => registerWriteTools(s as any, mkEnv(), api()));
    const r = await reply(client, "update_threshold_settings", { sport: "Ride", ftp: 300, dry_run: true });
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/^Error: /);
    expect(r.text).toMatch(/15%|more than/i);
    expect(r.text).not.toContain("secret-key");
  });
  it("IntervalsError (a refusal from intervals.icu): the 'not retried' message, isError, and the log entry is removed", async () => {
    const kv = fakeUndoLog();
    const client = await connect((s) => registerWriteTools(s as any, mkEnv(kv), api({ putStatus: 422 })));
    const r = await reply(client, "set_activity_feedback", { activity_id: "i100", rpe: 8, dry_run: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^[^E].*422.*not retried/s);
    expect(kv.store.size).toBe(0);
  });
  it("unknown outcome (network failure after sending): the 'may or may not' message, isError, and the undo entry is kept", async () => {
    const kv = fakeUndoLog();
    const client = await connect((s) => registerWriteTools(s as any, mkEnv(kv), api({ putThrows: true })));
    const r = await reply(client, "set_activity_feedback", { activity_id: "i100", rpe: 8, dry_run: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/may or may not have gone through.*get_activity.*undo_last_write can reverse it/s);
    expect(JSON.parse([...kv.store.values()][0])).toMatchObject({ outcome: "unknown", undoable: true });
  });
  it("an unlisted-group write tool does not exist (calling it is an unknown-tool error)", async () => {
    const client = await connect((s) => registerWriteTools(s as any, { ...mkEnv(), WRITE_GROUPS: "" }, api()));
    const res: any = await client.callTool({ name: "add_activity_note", arguments: {} }).catch((e) => ({ isError: true, text: String(e.message) }));
    expect(res.isError).toBe(true);
  });
});

it("the server reports the version from package.json", async () => {
  const client = await connect(() => {});
  expect(client.getServerVersion()?.version).toBe(pkg.version);
});
