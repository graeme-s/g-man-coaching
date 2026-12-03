// The read tools. Each tool lives in its own module under readtools/ (schemas, description and handler together);
// this file gathers them in one place and builds the description list.
import type { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_TIMEZONE, type IntervalsEnv } from "./intervals";
import { activityInput, activityOutput, activityTool } from "./readtools/activity";
import { aerobicInput, aerobicOutput, aerobicTool } from "./readtools/aerobic";
import { calendarInput, calendarOutput, calendarTool } from "./readtools/calendar";
import { hrCurveInput, hrCurveOutput, hrCurveTool } from "./readtools/hrcurve";
import { listInput, listOutput, listActivitiesTool } from "./readtools/list";
import { powerCurveInput, powerCurveOutput, powerCurveTool } from "./readtools/powercurve";
import { runPaceInput, runPaceOutput, runPaceTool } from "./readtools/runpace";
import { similarEffortsInput, similarEffortsOutput, similarEffortsTool } from "./readtools/similar";
import { snapshotOutput, snapshotTool } from "./readtools/snapshot";
import { trendsInput, trendsOutput, trendsTool } from "./readtools/trends";
import { weeklyInput, weeklyOutput, weeklyTool } from "./readtools/weekly";
import { windowInput, windowOutput, windowTool } from "./readtools/window";
import { windowDescription } from "./readtools/window";
import { calendarDescription } from "./readtools/calendar";
import { powerCurveDescription } from "./readtools/powercurve";
import { hrCurveDescription } from "./readtools/hrcurve";
import { similarEffortsDescription } from "./readtools/similar";
import { runPaceDescription } from "./readtools/runpace";
import { aerobicDescription } from "./readtools/aerobic";
import { snapshotDescription } from "./readtools/snapshot";
import { activityDescription } from "./readtools/activity";
import { listActivitiesDescription } from "./readtools/list";
import { weeklyDescription } from "./readtools/weekly";
import { trendsDescription } from "./readtools/trends";

export { GLOSSARY } from "./readtools/schemas";
export * from "./readtools/activity";
export * from "./readtools/aerobic";
export * from "./readtools/calendar";
export * from "./readtools/hrcurve";
export * from "./readtools/list";
export * from "./readtools/powercurve";
export * from "./readtools/runpace";
export * from "./readtools/similar";
export * from "./readtools/snapshot";
export * from "./readtools/trends";
export * from "./readtools/weekly";
export * from "./readtools/window";

// Tool descriptions, with dates described in the athlete's timezone (the TIMEZONE var).
export function buildToolDescriptions(tz: string = DEFAULT_TIMEZONE) {
  return {
    get_activity_window: windowDescription(),
    get_calendar: calendarDescription(tz),
    get_power_curve: powerCurveDescription(tz),
    get_hr_curve: hrCurveDescription(),
    find_similar_efforts: similarEffortsDescription(),
    get_run_pace: runPaceDescription(),
    get_aerobic_efficiency: aerobicDescription(tz),
    get_snapshot: snapshotDescription(tz),
    get_activity: activityDescription(),
    list_activities: listActivitiesDescription(),
    get_weekly_summary: weeklyDescription(tz),
    get_trends: trendsDescription(),
  };
}

export const toolDescriptions = buildToolDescriptions();

// One read tool as the server registers it. `run` already turns thrown errors into MCP tool errors (see withErrors).
export interface ReadToolDef {
  name: keyof ReturnType<typeof buildToolDescriptions>;
  inputSchema?: Record<string, z.ZodTypeAny>;
  outputSchema: Record<string, z.ZodTypeAny>;
  run: (env: IntervalsEnv, args: any) => Promise<CallToolResult>;
}

// Every read tool, in registration order.
export const READ_TOOLS: ReadToolDef[] = [
  { name: "get_snapshot", outputSchema: snapshotOutput, run: (env) => snapshotTool(env) },
  { name: "get_activity", inputSchema: activityInput, outputSchema: activityOutput, run: (env, args) => activityTool(env, args) },
  { name: "list_activities", inputSchema: listInput, outputSchema: listOutput, run: (env, args) => listActivitiesTool(env, args) },
  { name: "get_trends", inputSchema: trendsInput, outputSchema: trendsOutput, run: (env, args) => trendsTool(env, args) },
  { name: "get_weekly_summary", inputSchema: weeklyInput, outputSchema: weeklyOutput, run: (env, args) => weeklyTool(env, args) },
  { name: "get_power_curve", inputSchema: powerCurveInput, outputSchema: powerCurveOutput, run: (env, args) => powerCurveTool(env, args) },
  { name: "get_hr_curve", inputSchema: hrCurveInput, outputSchema: hrCurveOutput, run: (env, args) => hrCurveTool(env, args) },
  { name: "find_similar_efforts", inputSchema: similarEffortsInput, outputSchema: similarEffortsOutput, run: (env, args) => similarEffortsTool(env, args) },
  { name: "get_run_pace", inputSchema: runPaceInput, outputSchema: runPaceOutput, run: (env, args) => runPaceTool(env, args) },
  { name: "get_aerobic_efficiency", inputSchema: aerobicInput, outputSchema: aerobicOutput, run: (env, args) => aerobicTool(env, args) },
  { name: "get_activity_window", inputSchema: windowInput, outputSchema: windowOutput, run: (env, args) => windowTool(env, args) },
  { name: "get_calendar", inputSchema: calendarInput, outputSchema: calendarOutput, run: (env, args) => calendarTool(env, args) },
];
