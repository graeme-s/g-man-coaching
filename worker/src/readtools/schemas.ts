// Schema pieces and text shared by several read tools.
import { z } from "zod";

// The one-line pointer each read-tool description carries instead of the glossary text.
export const GLOSSARY_POINTER = "Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.";

// Explains the jargon once. It is sent as the MCP server `instructions`, not repeated in every tool description.
export const GLOSSARY =
  "Units: weight in kg, restingHR and avgHR in bpm, hrv in ms, sleepSecs/movingTimeSecs in seconds, " +
  "distanceMetres and elevationGain in metres, eftp in W (watts), calories in kcal. " +
  "CTL = fitness (training load weighted over the last 42 days). " +
  "ATL = fatigue (training load weighted over the last 7 days). " +
  "Form = CTL - ATL (negative means tired, positive means fresh). " +
  "rampRate = how fast CTL is rising or falling (CTL points per week). " +
  "hrZoneTimes = seconds spent in each heart-rate zone, Zone 1 first. " +
  "trainingLoad = the activity's training load (icu_training_load) that feeds CTL/ATL: power-based when the activity has power, otherwise heart-rate based. " +
  "hrLoad = heart-rate load only (can differ a lot from trainingLoad on a power ride). " +
  "avgPower and normalisedPower in W (watts), only on activities with power. " +
  "source = where the activity came from (e.g. ZWIFT, STRAVA); can_edit_feedback = false for Strava-imported activities, which RPE / feel / tags cannot be written to.";

// Fields may be missing in intervals.icu data. Tool output leaves empty fields out entirely
// (see stripEmpty in clean.ts), so they are optional here, never null.
export const num = z.number().optional();
// Every tool response carries this (spec Principle 4).
export const AS_OF = z.string().describe("When this response was produced: ISO 8601 local time with offset, e.g. 2026-11-30T21:40:00+00:00 (+01:00 in summer)");
export const activitySchema = z.object({
  id: z.string().optional().describe("intervals.icu activity id, exactly as intervals.icu gives it (e.g. \"i12345\"); use it with get_activity"),
  is_race: z.boolean().optional().describe("true when the name marks a race (\"Race:\" or \"Zwift Racing League\"); same rule as get_activity"),
  date: z.string().optional().describe("Local date, YYYY-MM-DD"),
  startLocal: z.string().optional().describe("Start time, local (athlete's timezone), e.g. 2026-06-14T07:30:00"),
  name: z.string().optional(),
  type: z.string().optional().describe("e.g. Run, Ride"),
  movingTimeSecs: num.describe("seconds"),
  distanceMetres: num.describe("metres"),
  avgHR: num.describe("bpm"),
  trainingLoad: num.describe("icu_training_load: the load that feeds CTL/ATL (power-based when power exists, else HR-based)"),
  hrLoad: num.describe("heart-rate load only; not what feeds CTL/ATL on a power ride"),
  avgPower: num.describe("W, average power (icu_average_watts)"),
  normalisedPower: num.describe("W, normalised power (icu_weighted_avg_watts)"),
  eftp: num.describe("W"),
  calories: num.describe("kcal"),
  elevationGain: num.describe("metres"),
  hrZoneTimes: z.array(z.number()).optional().describe("seconds per HR zone, Zone 1 first"),
  source: z.string().optional().describe("Where the activity came from, e.g. ZWIFT, STRAVA, GARMIN_CONNECT, OAUTH_CLIENT (first of source / oauth_client_name / device_name)"),
  can_edit_feedback: z.boolean().optional().describe("false for Strava-imported activities: RPE, feel and tags cannot be written to them through the API"),
});

export const formZoneSchema = z.enum(["transition", "fresh", "grey", "optimal", "high_risk"]);
