import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newMcpServer, registerReadTools } from "../src/mcp";
import { registerWriteTools } from "../src/writetools";

// Everything a client sees about every tool (read and write): name, description, annotations, input and output JSON schema.
// A refactor that changes any of it fails here. To change a tool on purpose, update test/__snapshots__/tools.json.
it("the registered tools, their descriptions and their schemas are unchanged", async () => {
  const env: any = {
    INTERVALS_API_KEY: "k",
    INTERVALS_ATHLETE_ID: "i0",
    TIMEZONE: "Europe/Paris",
    WRITE_GROUPS: "thresholds,calendar,notes,plan,wellness",
  };
  const server = newMcpServer();
  registerReadTools(server, env);
  registerWriteTools(server as any, env);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const sorted = [...tools].sort((x, y) => x.name.localeCompare(y.name));
  await expect(JSON.stringify({ instructions: client.getInstructions(), tools: sorted }, null, 2) + "\n").toMatchFileSnapshot("./__snapshots__/tools.json");
});
