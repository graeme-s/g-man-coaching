// The MCP server (Streamable HTTP at /mcp). One instance runs per client session as a Durable Object.
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env } from "./index";
import { DEFAULT_TIMEZONE } from "./intervals";
import { registerWriteTools } from "./writetools";
import {
  activityInput,
  activityOutput,
  calendarInput,
  calendarOutput,
  calendarTool,
  activityTool,
  listActivitiesTool,
  listInput,
  listOutput,
  snapshotOutput,
  snapshotTool,
  GLOSSARY,
  buildToolDescriptions,
  aerobicInput,
  aerobicOutput,
  aerobicTool,
  similarEffortsInput,
  similarEffortsOutput,
  similarEffortsTool,
  hrCurveInput,
  hrCurveOutput,
  hrCurveTool,
  powerCurveInput,
  runPaceInput,
  runPaceOutput,
  runPaceTool,
  powerCurveOutput,
  powerCurveTool,
  trendsInput,
  windowInput,
  windowOutput,
  windowTool,
  trendsOutput,
  trendsTool,
  weeklyInput,
  weeklyOutput,
  weeklyTool,
} from "./tools";

// The server object: its name and the glossary, sent once as the MCP `instructions`
// (instead of inside every tool description).
export const newMcpServer = () => new McpServer({ name: "G Man Coaching", version: "0.1.0" }, { instructions: GLOSSARY });

// Registers the read-only tools (they only read from intervals.icu).
export function registerReadTools(server: McpServer, env: Env) {
  // All tools are read-only: they only read from intervals.icu.
  const toolDescriptions = buildToolDescriptions(env.TIMEZONE || DEFAULT_TIMEZONE);
  const readOnly = { readOnlyHint: true, openWorldHint: true };

  server.registerTool(
    "get_snapshot",
    { description: toolDescriptions.get_snapshot, outputSchema: snapshotOutput, annotations: readOnly },
    () => snapshotTool(env),
  );
  server.registerTool(
    "get_activity",
    {
      description: toolDescriptions.get_activity,
      inputSchema: activityInput,
      outputSchema: activityOutput,
      annotations: readOnly,
    },
    (args) => activityTool(env, args),
  );
  server.registerTool(
    "list_activities",
    {
      description: toolDescriptions.list_activities,
      inputSchema: listInput,
      outputSchema: listOutput,
      annotations: readOnly,
    },
    (args) => listActivitiesTool(env, args),
  );
  server.registerTool(
    "get_trends",
    {
      description: toolDescriptions.get_trends,
      inputSchema: trendsInput,
      outputSchema: trendsOutput,
      annotations: readOnly,
    },
    (args) => trendsTool(env, args),
  );
  server.registerTool(
    "get_weekly_summary",
    {
      description: toolDescriptions.get_weekly_summary,
      inputSchema: weeklyInput,
      outputSchema: weeklyOutput,
      annotations: readOnly,
    },
    (args) => weeklyTool(env, args),
  );
  server.registerTool(
    "get_power_curve",
    {
      description: toolDescriptions.get_power_curve,
      inputSchema: powerCurveInput,
      outputSchema: powerCurveOutput,
      annotations: readOnly,
    },
    (args) => powerCurveTool(env, args),
  );
  server.registerTool(
    "get_hr_curve",
    {
      description: toolDescriptions.get_hr_curve,
      inputSchema: hrCurveInput,
      outputSchema: hrCurveOutput,
      annotations: readOnly,
    },
    (args) => hrCurveTool(env, args),
  );
  server.registerTool(
    "find_similar_efforts",
    {
      description: toolDescriptions.find_similar_efforts,
      inputSchema: similarEffortsInput,
      outputSchema: similarEffortsOutput,
      annotations: readOnly,
    },
    (args) => similarEffortsTool(env, args),
  );
  server.registerTool(
    "get_run_pace",
    {
      description: toolDescriptions.get_run_pace,
      inputSchema: runPaceInput,
      outputSchema: runPaceOutput,
      annotations: readOnly,
    },
    (args) => runPaceTool(env, args),
  );
  server.registerTool(
    "get_aerobic_efficiency",
    {
      description: toolDescriptions.get_aerobic_efficiency,
      inputSchema: aerobicInput,
      outputSchema: aerobicOutput,
      annotations: readOnly,
    },
    (args) => aerobicTool(env, args),
  );
  server.registerTool(
    "get_activity_window",
    {
      description: toolDescriptions.get_activity_window,
      inputSchema: windowInput,
      outputSchema: windowOutput,
      annotations: readOnly,
    },
    (args) => windowTool(env, args),
  );

  server.registerTool(
    "get_calendar",
    {
      description: toolDescriptions.get_calendar,
      inputSchema: calendarInput,
      outputSchema: calendarOutput,
      annotations: readOnly,
    },
    (args) => calendarTool(env, args),
  );
}

export class GManMCP extends McpAgent<Env> {
  server = newMcpServer();

  async init() {
    registerReadTools(this.server, this.env);

    // Write tools (issue #54). Registered ONLY for the groups listed in WRITE_GROUPS (empty = none exist).
    registerWriteTools(this.server as any, this.env);
  }
}
