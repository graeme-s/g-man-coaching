// The MCP server (Streamable HTTP at /mcp). One instance runs per client session as a Durable Object.
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env } from "./index";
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
  toolDescriptions,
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

export class GManMCP extends McpAgent<Env> {
  server = new McpServer({ name: "G Man Coaching", version: "0.1.0" });

  async init() {
    // All tools are read-only: they only read from intervals.icu.
    const readOnly = { readOnlyHint: true, openWorldHint: true };

    this.server.registerTool(
      "get_snapshot",
      { description: toolDescriptions.get_snapshot, outputSchema: snapshotOutput, annotations: readOnly },
      () => snapshotTool(this.env),
    );
    this.server.registerTool(
      "get_activity",
      {
        description: toolDescriptions.get_activity,
        inputSchema: activityInput,
        outputSchema: activityOutput,
        annotations: readOnly,
      },
      (args) => activityTool(this.env, args),
    );
    this.server.registerTool(
      "list_activities",
      {
        description: toolDescriptions.list_activities,
        inputSchema: listInput,
        outputSchema: listOutput,
        annotations: readOnly,
      },
      (args) => listActivitiesTool(this.env, args),
    );
    this.server.registerTool(
      "get_trends",
      {
        description: toolDescriptions.get_trends,
        inputSchema: trendsInput,
        outputSchema: trendsOutput,
        annotations: readOnly,
      },
      (args) => trendsTool(this.env, args),
    );
    this.server.registerTool(
      "get_weekly_summary",
      {
        description: toolDescriptions.get_weekly_summary,
        inputSchema: weeklyInput,
        outputSchema: weeklyOutput,
        annotations: readOnly,
      },
      (args) => weeklyTool(this.env, args),
    );
    this.server.registerTool(
      "get_power_curve",
      {
        description: toolDescriptions.get_power_curve,
        inputSchema: powerCurveInput,
        outputSchema: powerCurveOutput,
        annotations: readOnly,
      },
      (args) => powerCurveTool(this.env, args),
    );
    this.server.registerTool(
      "get_hr_curve",
      {
        description: toolDescriptions.get_hr_curve,
        inputSchema: hrCurveInput,
        outputSchema: hrCurveOutput,
        annotations: readOnly,
      },
      (args) => hrCurveTool(this.env, args),
    );
    this.server.registerTool(
      "find_similar_efforts",
      {
        description: toolDescriptions.find_similar_efforts,
        inputSchema: similarEffortsInput,
        outputSchema: similarEffortsOutput,
        annotations: readOnly,
      },
      (args) => similarEffortsTool(this.env, args),
    );
    this.server.registerTool(
      "get_run_pace",
      {
        description: toolDescriptions.get_run_pace,
        inputSchema: runPaceInput,
        outputSchema: runPaceOutput,
        annotations: readOnly,
      },
      (args) => runPaceTool(this.env, args),
    );
    this.server.registerTool(
      "get_aerobic_efficiency",
      {
        description: toolDescriptions.get_aerobic_efficiency,
        inputSchema: aerobicInput,
        outputSchema: aerobicOutput,
        annotations: readOnly,
      },
      (args) => aerobicTool(this.env, args),
    );
    this.server.registerTool(
      "get_activity_window",
      {
        description: toolDescriptions.get_activity_window,
        inputSchema: windowInput,
        outputSchema: windowOutput,
        annotations: readOnly,
      },
      (args) => windowTool(this.env, args),
    );

    this.server.registerTool(
      "get_calendar",
      {
        description: toolDescriptions.get_calendar,
        inputSchema: calendarInput,
        outputSchema: calendarOutput,
        annotations: readOnly,
      },
      (args) => calendarTool(this.env, args),
    );

    // Write tools (issue #54). Registered ONLY for the groups listed in WRITE_GROUPS (empty = none exist).
    registerWriteTools(this.server as any, this.env);
  }
}
