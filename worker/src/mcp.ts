// The MCP server (Streamable HTTP at /mcp). One instance runs per client session as a Durable Object.
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env } from "./index";
import { DEFAULT_TIMEZONE } from "./intervals";
import { registerWriteTools, type ToolRegistrar } from "./writetools";
import { GLOSSARY, READ_TOOLS, buildToolDescriptions } from "./tools";
import pkg from "../package.json";

// The server object: its name and the glossary, sent once as the MCP `instructions`
// (instead of inside every tool description).
export const newMcpServer = () => new McpServer({ name: "G Man Coaching", version: pkg.version }, { instructions: GLOSSARY });

// Registers the read-only tools (they only read from intervals.icu).
export function registerReadTools(server: ToolRegistrar, env: Env) {
  const toolDescriptions = buildToolDescriptions(env.TIMEZONE || DEFAULT_TIMEZONE);
  const annotations = { readOnlyHint: true, openWorldHint: true };
  for (const t of READ_TOOLS) {
    server.registerTool(
      t.name,
      { description: toolDescriptions[t.name], inputSchema: t.inputSchema, outputSchema: t.outputSchema, annotations },
      (args: any) => t.run(env, args),
    );
  }
}

export class GManMCP extends McpAgent<Env> {
  server = newMcpServer();

  async init() {
    registerReadTools(this.server, this.env);

    // Write tools (issue #54). Registered ONLY for the groups listed in WRITE_GROUPS (empty = none exist).
    registerWriteTools(this.server, this.env);
  }
}
