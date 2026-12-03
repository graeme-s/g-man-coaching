import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newMcpServer, registerReadTools } from "../src/mcp";
import { GLOSSARY } from "../src/tools";

// What a client receives when it connects: the server instructions plus the tool list.
async function connect(env: any) {
  const server = newMcpServer();
  registerReadTools(server, env);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

it("the glossary reaches the client exactly once: in the instructions, not in any tool description", async () => {
  const client = await connect({ INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0", TIMEZONE: "Europe/Paris" });
  const { tools } = await client.listTools();
  const received = (client.getInstructions() ?? "") + "\n" + JSON.stringify(tools);
  expect(client.getInstructions()).toContain(GLOSSARY);
  expect(received.split(GLOSSARY).length - 1).toBe(1);
  expect(tools.length).toBeGreaterThanOrEqual(11);
  for (const t of tools) expect(t.description).toContain("instructions");
  expect(JSON.stringify(tools)).toContain("Europe/Paris");
  expect(JSON.stringify(tools)).not.toContain("Europe/London");
});
