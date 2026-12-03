// Ties the dashboard to the contract: runs the dashboard's own loader code (dashboard/index.html) against a recording stand-in
// for each tool's answer, notes every field the loader reads, and fails if a field is not pinned in contract.test.ts for that
// tool. So a Worker change that drops a field the dashboard reads fails CI, and so does a dashboard that reads an unpinned field.
import { describe, expect, it } from "vitest";
// @ts-ignore: vite's ?raw import gives the file text
import indexHtml from "../../dashboard/index.html?raw";
// @ts-ignore: vite's ?raw import gives the file text
import datasetsText from "../../dashboard/datasets.json?raw";
import { PINNED, SNAPSHOT_NEXT_RACE, SNAPSHOT_RIDE_SETTINGS, TRENDS_LOW_DATA, TRENDS_VALUES, WEEKLY_PLANNED_SESSIONS } from "./contractpins";

type Loader = (input: { answer: unknown }) => unknown;

// Pins that contract.test.ts checks on a second fixture; they count as pinned here too.
const EXTRA_PINS: Record<string, string[]> = {
  get_snapshot: [...SNAPSHOT_NEXT_RACE, ...SNAPSHOT_RIDE_SETTINGS],
  get_trends: [...TRENDS_VALUES, ...TRENDS_LOW_DATA],
  get_weekly_summary: WEEKLY_PLANNED_SESSIONS,
};

// Fields the dashboard reads that are deliberately not pinned. Each needs a reason.
const ALLOWED: Record<string, string[]> = {
  get_snapshot: [
    "readiness.hrv.date", // the dashboard reads it but the Worker never sends it (always empty): nothing to pin
    "calendar_unavailable", // an error signal: only present when the calendar could not be read
  ],
  get_weekly_summary: ["planned_unavailable"], // an error signal: only present when the planned sessions could not be read
  get_aerobic_efficiency: ["aerobic_efficiency_unavailable"], // an error signal: only present when the aerobic data could not be read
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
const pinsFor = (tool: string) => [...(PINNED[tool] ?? []), ...(EXTRA_PINS[tool] ?? [])].map((l) => l.split(": ")[0]);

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
