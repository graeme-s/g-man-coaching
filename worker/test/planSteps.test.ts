// Structured workout steps (#76): rendering, limits, refusals, moving_time, the write body, read-back flags, undo.
import { describe, expect, it } from "vitest";
import { renderSteps, parseSteps, splitDescription, descriptionProblem } from "../src/workoutsteps";
import { updatePlannedSessionTool, writeWeekPlanTool } from "../src/planwrite";
import { checkWrite, WriteRefused, type WriteEnv } from "../src/writes";
import { undoLastWriteTool } from "../src/writetools";
import { liveCalendar } from "./liveCalendar";
import { fakeUndoLog } from "./fakeUndoLog";

const NOW = new Date("2026-12-02T09:00:00Z");
const mkEnv = (groups = "plan"): WriteEnv & { UNDO_LOG: any } =>
  ({ INTERVALS_API_KEY: "secret-key", INTERVALS_ATHLETE_ID: "i0", WRITE_GROUPS: groups, UNDO_LOG: fakeUndoLog() as any }) as any;

// Like the live calendar, but Intervals "parses" a description with step lines into a workout_doc (unless `parse` is false), and can add push_errors.
function cal(opts: { parse?: boolean; pushErrors?: boolean } = {}, initial: any[] = []) {
  const c = liveCalendar(initial);
  const fetchFn = async (url: string, init?: RequestInit) => {
    const res = await c.fetchFn(url, init);
    if (!init?.method || init.method === "GET" || init.method === "DELETE") return res;
    const dress = (e: any) => ({ ...e, ...(opts.parse !== false && /^- /m.test(e.description ?? "") ? { workout_doc: { steps: [{ duration: 600 }] } } : {}), ...(opts.pushErrors ? { push_errors: [{ msg: "no sync" }] } : {}) });
    const j: any = await res.json();
    return new Response(JSON.stringify(Array.isArray(j) ? j.map(dress) : dress(j)));
  };
  return { ...c, fetchFn };
}
const steps = [{ minutes: 10, pct_ftp: 55, label: "Warmup" }, { minutes: 30, pct_ftp: 65 }, { minutes: 5, pct_ftp: 50, label: "Cooldown" }];
const session = (over: any = {}) => ({ date: "2026-12-03", kind: "anchor" as const, name: "Z2 endurance", type: "VirtualRide" as const, steps, ...over });
const run = (sessions: any[], c = cal(), dry = false) => writeWeekPlanTool(mkEnv(), { sessions, dry_run: dry }, c.fetchFn, NOW);

describe("renderSteps (pure)", () => {
  it("simple steps, one per line", () => {
    expect(renderSteps([{ minutes: 10, pct_ftp: 55 }, { minutes: 30, pct_ftp: 65 }, { minutes: 5, pct_ftp: 50 }])).toBe("- 10m 55%\n- 30m 65%\n- 5m 50%");
  });
  it("ramp, cadence and label", () => {
    expect(renderSteps([{ minutes: 10, pct_ftp: 50, pct_ftp_to: 75 }])).toBe("- 10m ramp 50-75%");
    expect(renderSteps([{ minutes: 5, pct_ftp: 65, cadence: 90 }])).toBe("- 5m 65% 90rpm");
    expect(renderSteps(steps)).toBe("- Warmup 10m 55%\n- 30m 65%\n- Cooldown 5m 50%");
    expect(renderSteps([{ minutes: 5, pct_ftp: 50, pct_ftp_to: 75, cadence: 90, label: "Build up" }])).toBe("- Build up 5m ramp 50-75% 90rpm");
  });
  it("half minutes are written in seconds", () => {
    expect(renderSteps([{ minutes: 1.5, pct_ftp: 120 }, { minutes: 0.5 + 1, pct_ftp: 50 }])).toBe("- 90s 120%\n- 90s 50%");
  });
  it("a repeat is Nx plus its steps, with a blank line before and after", () => {
    const out = renderSteps([{ minutes: 10, pct_ftp: 55 }, { repeat: 3, steps: [{ minutes: 1.5, pct_ftp: 120 }, { minutes: 3, pct_ftp: 50 }] }, { minutes: 5, pct_ftp: 50 }]);
    expect(out).toBe("- 10m 55%\n\n3x\n- 90s 120%\n- 3m 50%\n\n- 5m 50%");
    expect(renderSteps([{ repeat: 2, steps: [{ minutes: 5, pct_ftp: 100 }] }])).toBe("2x\n- 5m 100%"); // no stray blank lines at the ends
  });
});

describe("limits", () => {
  const bad = (items: any) => expect(() => parseSteps(items)).toThrow(/not valid/);
  const s = (o: any = {}) => ({ minutes: 10, pct_ftp: 60, ...o });
  it("refuses every limit", () => {
    bad([]); bad(Array.from({ length: 21 }, () => s({ minutes: 1 })));
    bad([s({ minutes: 0.5 })]); bad([s({ minutes: 241 })]); bad([s({ minutes: 1.25 })]);
    bad([s({ pct_ftp: 39 })]); bad([s({ pct_ftp: 151 })]); bad([s({ pct_ftp: 60.5 })]);
    bad([s({ pct_ftp_to: 39 })]); bad([s({ pct_ftp_to: 151 })]);
    bad([s({ cadence: 49 })]); bad([s({ cadence: 131 })]); bad([s({ cadence: 90.5 })]);
    bad([s({ label: "x".repeat(41) })]); bad([s({ label: "10m 100%" })]); bad([s({ label: "- hack" })]); bad([s({ label: "a\nb" })]);
    bad([{ repeat: 1, steps: [s()] }]); bad([{ repeat: 21, steps: [s()] }]); bad([{ repeat: 2, steps: [] }]);
    bad([{ repeat: 2, steps: Array.from({ length: 11 }, () => s({ minutes: 1 })) }]);
    bad([{ repeat: 2, steps: [{ repeat: 2, steps: [s()] }] }]); // no nested repeats
    bad([s({ extra: 1 })]);
    bad([s({ minutes: 240 }), s({ minutes: 121 })]); // 361 minutes
    bad([{ repeat: 20, steps: [s({ minutes: 20 })] }]); // 400 expanded
  });
  it("accepts the edges", () => {
    expect(() => parseSteps([s({ minutes: 1, pct_ftp: 40, cadence: 50 }), s({ minutes: 240, pct_ftp: 150, cadence: 130, pct_ftp_to: 150 })])).not.toThrow(); // 241 min
    expect(() => parseSteps([{ repeat: 20, steps: [s({ minutes: 18 })] }])).not.toThrow(); // 360
  });
});

describe("write_week_plan with steps", () => {
  it("the POST body has the rendered description and computed moving_time, and no workout_doc", async () => {
    const c = cal();
    await run([session({ description: "Steady aerobic ride.", duration_minutes: 45 })], c);
    const body = c.writes()[0].body[0];
    expect(body.description).toBe("Steady aerobic ride.\n\n- Warmup 10m 55%\n- 30m 65%\n- Cooldown 5m 50%");
    expect(body.moving_time).toBe(45 * 60);
    expect(Object.keys(body)).not.toContain("workout_doc");
    expect(Object.keys(body)).not.toContain("file_contents");
  });
  it("moving_time is computed from the steps, repeats expanded, overriding a missing or close duration", async () => {
    const c = cal();
    await run([session({ steps: [{ minutes: 10, pct_ftp: 55 }, { repeat: 4, steps: [{ minutes: 1.5, pct_ftp: 120 }, { minutes: 3, pct_ftp: 50 }] }] })], c);
    expect(c.writes()[0].body[0].moving_time).toBe((10 + 4 * 4.5) * 60);
    const c2 = cal();
    await run([session({ duration_minutes: 48 })], c2); // steps = 45 min, within 10%
    expect(c2.writes()[0].body[0].moving_time).toBe(45 * 60);
  });
  it("refuses a duration that disagrees with the steps by more than 10%", async () => {
    const c = cal();
    await expect(run([session({ duration_minutes: 60 })], c)).rejects.toThrow(/disagrees with the steps/);
    expect(c.writes()).toHaveLength(0);
  });
  it("refuses bad steps and steps under 5 minutes, writing nothing", async () => {
    const c = cal();
    await expect(run([session({ steps: [{ minutes: 500, pct_ftp: 60 }] })], c)).rejects.toThrow(/not valid/);
    await expect(run([session({ steps: [{ minutes: 3, pct_ftp: 60 }] })], c)).rejects.toThrow(/under 5 minutes/);
    expect(c.writes()).toHaveLength(0);
  });
  it("refuses step-like free text", async () => {
    const c = cal();
    for (const d of ["Nice.\n- 10m 55%", "  - dash line", "3x", "warm up\n 5x \ncool"]) {
      await expect(run([session({ description: d })], c)).rejects.toThrow(/looks like workout syntax/);
    }
    await expect(run([session({ steps: undefined, description: "- 10m 55%" })], c)).rejects.toThrow(/workout syntax/);
    expect(c.writes()).toHaveLength(0);
    await run([session({ description: "Plain words, 3x a week is fine; 10 - 5 = 5." })], c); // not at line start
    expect(c.writes()).toHaveLength(1);
  });
  it("refuses steps on a NOTE (bonus)", async () => {
    await expect(run([{ date: "2026-12-04", kind: "bonus", name: "Easy spin", steps }])).rejects.toThrow(/cannot carry steps/);
  });
  it("a WORKOUT without steps is listed as calendar_only, one with steps is not", async () => {
    const r: any = (await run([session(), session({ date: "2026-12-04", name: "Plain ride", steps: undefined })], cal(), true)).structuredContent;
    expect(r.calendar_only).toEqual(["gman-2026W49-fri-plain-ride"]);
  });
  it("read-back: structured true and push_errors reported", async () => {
    const r: any = (await run([session()], cal({ pushErrors: true }))).structuredContent;
    expect(r.structured).toBe(true);
    expect(r.sessions_structured).toEqual([{ key: "gman-2026W49-thu-z2-endurance", structured: true }]);
    expect(r.push_errors).toHaveLength(1);
    expect(r.warnings).toBeUndefined();
  });
  it("read-back: structured false warns in warnings and the summary", async () => {
    const r: any = (await run([session()], cal({ parse: false }))).structuredContent;
    expect(r.structured).toBe(false);
    expect(r.warnings.join(" ")).toMatch(/did NOT turn it into a structured workout/);
    expect(r.summary).toMatch(/WARNING/);
  });
  it("no structured flag for a session sent without steps", async () => {
    const r: any = (await run([session({ steps: undefined })])).structuredContent;
    expect(r.structured).toBeUndefined();
  });
  it("writing the same stepped plan again is a no_change (full description compared)", async () => {
    const c = cal(); const env = mkEnv();
    await writeWeekPlanTool(env, { sessions: [session()], dry_run: false }, c.fetchFn, NOW);
    const r: any = (await writeWeekPlanTool(env, { sessions: [session()], dry_run: false }, c.fetchFn, NOW)).structuredContent;
    expect(r.no_change).toBe(true);
    expect(c.writes()).toHaveLength(1);
  });
  it("undo of a stepped write removes it; undo of an update restores the old description", async () => {
    const c = cal(); const env = mkEnv();
    await writeWeekPlanTool(env, { sessions: [session()], dry_run: false }, c.fetchFn, NOW);
    await writeWeekPlanTool(env, { sessions: [session({ steps: [{ minutes: 20, pct_ftp: 70 }] })], dry_run: false }, c.fetchFn, NOW);
    expect(c.events[0].description).toBe("- 20m 70%");
    await undoLastWriteTool(env, { dry_run: false }, c.fetchFn, NOW);
    expect(c.events[0].description).toBe("- Warmup 10m 55%\n- 30m 65%\n- Cooldown 5m 50%");
    expect(c.events[0].moving_time).toBe(45 * 60);
    await undoLastWriteTool(env, { dry_run: false }, c.fetchFn, NOW);
    expect(c.events).toHaveLength(0);
  });
});

describe("update_planned_session with steps", () => {
  const K = "gman-2026W49-thu-z2-endurance";
  const setup = async (c = cal()) => { const env = mkEnv(); await writeWeekPlanTool(env, { sessions: [session({ description: "Easy." })], dry_run: false }, c.fetchFn, NOW); return { c, env }; };
  const upd = (env: any, c: any, changes: any) => updatePlannedSessionTool(env, { key: K, changes, dry_run: false }, c.fetchFn, NOW);
  it("new steps replace the old, keep the text, set moving_time, report structured", async () => {
    const { c, env } = await setup();
    const r: any = (await upd(env, c, { steps: [{ minutes: 60, pct_ftp: 65 }] })).structuredContent;
    expect(c.events[0].description).toBe("Easy.\n\n- 60m 65%");
    expect(c.events[0].moving_time).toBe(3600);
    expect(r.structured).toBe(true);
  });
  it("changing only the description keeps the steps", async () => {
    const { c, env } = await setup();
    await upd(env, c, { description: "Harder than it looks." });
    expect(c.events[0].description).toBe("Harder than it looks.\n\n- Warmup 10m 55%\n- 30m 65%\n- Cooldown 5m 50%");
  });
  it("refuses step-like text, a NOTE with steps, a clashing duration", async () => {
    const { c, env } = await setup();
    await expect(upd(env, c, { description: "x\n- 5m 50%" })).rejects.toThrow(/workout syntax/);
    await expect(upd(env, c, { steps, duration_minutes: 90 })).rejects.toThrow(/disagrees/);
    const note = cal({}, [{ id: 7, category: "NOTE", start_date_local: "2026-12-04T00:00:00", name: "Spin", external_id: "gman-2026W49-fri-spin", tags: ["g-man"] }]);
    await expect(updatePlannedSessionTool(mkEnv(), { key: "gman-2026W49-fri-spin", changes: { steps }, dry_run: false }, note.fetchFn, NOW)).rejects.toThrow(/cannot carry steps/);
  });
  it("warns when a stepped update comes back unstructured", async () => {
    const { c, env } = await setup(cal({ parse: false }));
    const r: any = (await upd(env, c, { name: "Renamed" })).structuredContent;
    expect(r.structured).toBe(false);
    expect(r.summary).toMatch(/WARNING/);
  });
});

describe("the guard", () => {
  const base = { category: "WORKOUT", start_date_local: "2026-12-03T00:00:00", name: "x", type: "Ride", external_id: "gman-2026W49-thu-x", tags: ["g-man"] };
  const check = (o: any) => { try { checkWrite(mkEnv(), { method: "PUT", path: "athlete/i0/events/7", body: { ...base, ...o }, group: "plan" }); return "ok"; } catch (e) { return (e as WriteRefused).message; } };
  it("accepts the rendered block, refuses foreign syntax, NOTE steps, workout_doc and file_contents", () => {
    expect(check({ description: "Text.\n\n- 10m 55%\n\n3x\n- 90s 120%\n- 3m ramp 50-75% 90rpm\n\n- Warmup 5m 50%" })).toBe("ok");
    expect(check({ description: "Text.\n\n- 10m 55%\n- anything goes here" })).toMatch(/not a workout step/);
    expect(check({ category: "NOTE", description: "- 10m 55%" })).toMatch(/NOTE cannot carry/);
    expect(check({ workout_doc: { steps: [] } })).toMatch(/workout_doc/);
    expect(check({ file_contents: "x" })).toMatch(/file_contents/);
    expect(check({ description: "x".repeat(1001) })).toMatch(/1000/);
  });
  it("splitDescription and descriptionProblem agree", () => {
    expect(splitDescription("Hi\n\n- 5m 50%")).toEqual({ text: "Hi", block: "- 5m 50%" });
    expect(descriptionProblem("Hi", "WORKOUT")).toBeUndefined();
  });
});
