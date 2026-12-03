// The read tools. Each tool lives in its own module under readtools/ (schemas, description and handler together);
// this file gathers them in one place and builds the description list.
import { DEFAULT_TIMEZONE } from "./intervals";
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
