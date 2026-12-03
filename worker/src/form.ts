// Form (TSB) bands. Form = CTL - ATL. Bands can be read as an absolute number or as a percentage of CTL.
// Percent is the default; switch with the FORM_BAND_MODE var in wrangler.toml ("percent" | "absolute").
import { round2 } from "./util";


export type FormMode = "percent" | "absolute";
export type FormZone = "transition" | "fresh" | "grey" | "optimal" | "high_risk";
export const DEFAULT_FORM_MODE: FormMode = "percent";

// Band edges (same numbers for both modes: points in absolute mode, percent of CTL in percent mode).
//   transition: value  >  +20            (exclusive: exactly +20 is fresh)
//   fresh:      +5  <= value <= +20      (both ends inclusive)
//   grey:       -10 <= value <  +5       (-10 inclusive, +5 exclusive: exactly +5 is fresh)
//   optimal:    -30 <= value <  -10      (-30 inclusive, -10 exclusive: exactly -10 is grey)
//   high_risk:  value < -30              (exclusive: exactly -30 is optimal)
export const FORM_EDGES = { transition: 20, fresh: 5, grey: -10, optimal: -30 } as const;

export interface FormBand { zone: FormZone; from: number | null; to: number | null } // null = open end

// The bands as a list, highest zone first, in the units of the mode (percent of CTL, or points). Edge rules are in the table above.
export const formBands = (): FormBand[] => {
  const e = FORM_EDGES;
  return [
    { zone: "transition", from: e.transition, to: null },
    { zone: "fresh", from: e.fresh, to: e.transition },
    { zone: "grey", from: e.grey, to: e.fresh },
    { zone: "optimal", from: e.optimal, to: e.grey },
    { zone: "high_risk", from: null, to: e.optimal },
  ];
};

// Anything other than "absolute" (unset, empty, typo) means percent.
export const parseFormMode = (v: unknown): FormMode =>
  typeof v === "string" && v.trim().toLowerCase() === "absolute" ? "absolute" : DEFAULT_FORM_MODE;


// (CTL - ATL) / CTL * 100; null if either is missing or CTL <= 0.
export function formPercent(ctl: number | null | undefined, atl: number | null | undefined): number | null {
  if (typeof ctl !== "number" || typeof atl !== "number" || !Number.isFinite(ctl) || !Number.isFinite(atl) || ctl <= 0) return null;
  return round2(((ctl - atl) / ctl) * 100);
}

// Which band a form value falls in. `value` is points (absolute mode) or percent of CTL (percent mode);
// the edges are the same numbers either way. null if value is missing.
export function formZone(value: number | null | undefined, _mode: FormMode = DEFAULT_FORM_MODE): FormZone | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const e = FORM_EDGES;
  if (value > e.transition) return "transition";
  if (value >= e.fresh) return "fresh";
  if (value >= e.grey) return "grey";
  if (value >= e.optimal) return "optimal";
  return "high_risk";
}

// Zone from the day's CTL and ATL under the configured mode (percent reads the % of CTL, absolute reads CTL - ATL).
export function zoneFor(ctl: number | null, atl: number | null, mode: FormMode): FormZone | null {
  if (ctl === null || atl === null) return null;
  return formZone(mode === "percent" ? formPercent(ctl, atl) : round2(ctl - atl), mode);
}
