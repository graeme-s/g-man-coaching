import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newMcpServer, registerReadTools } from "../src/mcp";
import { WRITE_TOOLS, registerWriteTools } from "../src/writetools";

// docs/tools.md is generated from what an MCP client sees (default timezone, every write group on).
// To refresh it after changing a tool: `npm run docs:tools` (this test with -u), then commit docs/tools.md.

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

function typeOf(p: any): string {
  if (!p || typeof p !== "object") return "any";
  if (p.enum) return p.enum.map((v: unknown) => JSON.stringify(v)).join(" \\| ");
  const alt = p.anyOf ?? p.oneOf;
  if (alt) return [...new Set(alt.map(typeOf))].join(" \\| ");
  if (Array.isArray(p.type)) return p.type.join(" \\| ");
  if (p.type === "array") return `${typeOf(p.items)}[]`;
  return p.type ?? "any";
}

function paramTable(schema: any): string {
  const props = schema?.properties ?? {};
  const names = Object.keys(props);
  if (!names.length) return "_No parameters._\n";
  const required = new Set<string>(schema.required ?? []);
  const rows = names.map((n) => `| \`${n}\` | ${typeOf(props[n])} | ${required.has(n) ? "yes" : "no"} | ${esc(props[n].description ?? "")} |`);
  return ["| Parameter | Type | Required | Description |", "| --- | --- | --- | --- |", ...rows].join("\n") + "\n";
}

async function generate(): Promise<string> {
  const env: any = {
    INTERVALS_API_KEY: "k",
    INTERVALS_ATHLETE_ID: "i0",
    WRITE_GROUPS: "thresholds,calendar,notes,plan,wellness",
  };
  const server = newMcpServer();
  registerReadTools(server, env);
  registerWriteTools(server as any, env);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const groupsOf = new Map(WRITE_TOOLS.map((t) => [t.name, t.groups]));
  const byName = (x: { name: string }, y: { name: string }) => x.name.localeCompare(y.name);
  const read = tools.filter((t) => t.annotations?.readOnlyHint).sort(byName);
  const write = tools.filter((t) => !t.annotations?.readOnlyHint).sort(byName);

  const out: string[] = [
    "<!-- GENERATED FILE: do not edit by hand. Run `npm run docs:tools` (in worker/) to regenerate it. -->",
    "",
    "# Tool reference",
    "",
    "This is exactly what Claude sees: the server instructions and, for every tool, its description and input parameters. It is generated from the code (default timezone, all write groups switched on), so it cannot drift. Output schemas are not listed here; see `worker/test/__snapshots__/tools.json` for the full machine-readable form.",
    "",
    "## Glossary (server instructions)",
    "",
    client.getInstructions() ?? "",
    "",
    "## Read-only tools",
    "",
  ];
  const section = (t: any, kind: string) => {
    out.push(`### \`${t.name}\``, "", kind, "", t.description, "", paramTable(t.inputSchema));
  };
  for (const t of read) section(t, "**Read-only.**");
  out.push("## Write tools", "");
  for (const t of write) {
    const groups = groupsOf.get(t.name);
    const group = groups ? `group ${groups.map((g) => `\`${g}\``).join(" or ")}` : "enabled when any group is on";
    section(t, `**Write** (${group}; tier \`${(t._meta as any)?.tier}\`).`);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

it("docs/tools.md matches the tools in code", async () => {
  const text = await generate();
  try {
    await expect(text).toMatchFileSnapshot("../../docs/tools.md");
  } catch (e: any) {
    throw new Error(`docs/tools.md is out of date. Run \`npm run docs:tools\` (in worker/) and commit the result.\n\n${e?.message ?? e}`);
  }
});
