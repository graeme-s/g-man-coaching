// Ties the dashboard to the contract: runs the dashboard's own loader code (dashboard/index.html) against a recording stand-in
// for each tool's answer, notes every field the loader reads, and fails if a field is not pinned in contract.test.ts for that
// tool. So a Worker change that drops a field the dashboard reads fails CI, and so does a dashboard that reads an unpinned field.
import { describe, expect, it } from "vitest";
// @ts-ignore: vite's ?raw import gives the file text
import indexHtml from "../../dashboard/index.html?raw";
// @ts-ignore: vite's ?raw import gives the file text
import datasetsText from "../../dashboard/datasets.json?raw";
import { PINNED, SNAPSHOT_NEXT_RACE } from "./contractpins";

type Loader = (input: { answer: unknown }) => unknown;

// Fields the dashboard reads that are deliberately not pinned. Each needs a reason.
const ALLOWED: Record<string, string[]> = {
  get_snapshot: [
    // The loader stores form bands as JSON without reading into them (from/to are left out at open ends, so they are not pinned).
    // Older-Worker fallbacks and optional values (absent when intervals.icu has no data for them).
    "readiness.form.percent", "readiness.hrv.low", "readiness.hrv.high", "readiness.hrv.date",
    "readiness.hrv.last_known.value", "readiness.hrv.last_known.date", "readiness.restingHR.last_known.value", "readiness.restingHR.last_known.date",
    "readiness.sleep.last_known.hours", "readiness.sleep.last_known.date",
    "settings.sports.Ride", "settings.sports.Ride.ftp", "settings.sports.Ride.lthr", "settings.sports.Ride.updated",
    "settings.sports.VirtualRide.indoor_ftp",
    "calendar_unavailable", // only present when the calendar could not be read
  ],
  list_activities: [],
  get_trends: [
    "metrics.*.series[].value", "metrics.*.rolling7[].date", "metrics.*.rolling7[].value", // series items are only pinned for weight; values may be null
    "metrics.*.change28d_basis.then_n", "metrics.*.low_data", // present only where there is a basis / too little data
  ],
  get_weekly_summary: [
    "planned_unavailable", "planned.bonus_planned", "planned.bonus_done", // optional: only when the plan was read / the Worker is new enough
    "planned.sessions", "planned.sessions[]", "planned.sessions[].date", "planned.sessions[].kind", "planned.sessions[].name",
    "planned.sessions[].type", "planned.sessions[].done",
  ],
  get_aerobic_efficiency: ["buckets[].previous.minutes", "aerobic_efficiency_unavailable"], // previous may be empty; flag only on failure
  get_power_curve: [],
};

// Every field read, as a path (a.b, a[].b, metrics.* for "any key of a map").
function recordReads(fn: Loader): Set<string> {
  const seen = new Set<string>();
  const arrayFns: Record<string, (path: string, make: (p: string) => any) => any> = {
    map: (p, make) => (cb: any) => { cb(make(p + "[]"), 0); return []; },
    forEach: (p, make) => (cb: any) => { cb(make(p + "[]"), 0); },
    filter: (p, make) => (cb: any) => { cb(make(p + "[]"), 0); return []; },
    flatMap: (p, make) => (cb: any) => { cb(make(p + "[]"), 0); return []; },
    some: (p, make) => (cb: any) => { cb(make(p + "[]"), 0); return false; },
    find: (p, make) => (cb: any) => { cb(make(p + "[]"), 0); return make(p + "[]"); },
  };
  const make = (path: string): any => new Proxy({}, {
    get(_t, key) {
      if (typeof key === "symbol") return key === Symbol.toPrimitive ? () => 0 : undefined;
      if (key === "toJSON") return () => null; // JSON.stringify(field) must not walk into the stand-in
      if (key in arrayFns) return arrayFns[key](path, make);
      const next = path ? `${path}.${key}` : key;
      seen.add(next);
      return make(next);
    },
    has(_t, key) { if (typeof key === "string") seen.add(`${path}.${key}`); return true; },
    ownKeys() { return ["*"]; }, // a map such as metrics: one sample key
    getOwnPropertyDescriptor() { return { value: undefined, enumerable: true, configurable: true }; },
  });
  fn({ answer: make("") });
  return seen;
}

// A recorded path is covered when a pin equals it or goes deeper through it ("windows" is covered by "windows[].days"); "*" matches any key.
const pinMatches = (pin: string, path: string) => {
  const pattern = path.split("*").map((x) => x.replace(/[.\[\]]/g, "\\$&")).join("[^.\\[]+");
  return new RegExp(`^${pattern}(\\[\\]|\\.|$)`).test(pin);
};

function loadersOf(html: string): Map<string, Loader> {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]; // the first script holds the loaders
  const found = new Map<string, Loader>();
  new Function("dash", script)({ loader: (id: string, def: { fn: Loader }) => found.set(id, def.fn) });
  return found;
}

const datasets: Record<string, { source: { tool: string } }> = JSON.parse(datasetsText);
const loaders = loadersOf(indexHtml);
const pinsFor = (tool: string) => [...(PINNED[tool] ?? []), ...(tool === "get_snapshot" ? SNAPSHOT_NEXT_RACE : [])].map((l) => l.split(": ")[0]);

describe("dashboard loaders read only pinned fields", () => {
  it("every dataset in datasets.json has a loader and the other way round", () => {
    expect([...loaders.keys()].sort()).toEqual(Object.keys(datasets).sort());
  });

  it.each([...loaders.keys()])("%s", (id) => {
    const tool = datasets[id].source.tool;
    const pins = pinsFor(tool);
    const allowed = ALLOWED[tool] ?? [];
    expect(pins.length, `no pins for ${tool}`).toBeGreaterThan(0);
    const reads = recordReads(loaders.get(id)!);
    expect(reads.size).toBeGreaterThan(0);
    const unpinned = [...reads].filter((r) => !pins.some((p) => pinMatches(p, r)) && !allowed.some((a) => pinMatches(a, r)));
    expect(unpinned, `${id} (${tool}) reads fields that contract.test.ts does not pin`).toEqual([]);
  });

  it("every allow-listed path is still read by the dashboard (no stale entries)", () => {
    for (const [tool, list] of Object.entries(ALLOWED)) {
      const reads = new Set<string>();
      for (const [id, d] of Object.entries(datasets)) if (d.source.tool === tool) recordReads(loaders.get(id)!).forEach((r) => reads.add(r));
      expect(list.filter((a) => ![...reads].some((r) => pinMatches(a, r))), tool).toEqual([]);
    }
  });
});
