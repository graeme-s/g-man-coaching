// Tests for get_calendar and the snapshot's next race (issue #52). Fake fetch only: never the live API.
import { describe, expect, it } from "vitest";
import { getCalendar, getNextRace, mapEvent } from "../src/calendar";
import { calendarOutput, calendarTool, snapshotOutput, snapshotTool } from "../src/tools";
import { z } from "zod";

const env = { INTERVALS_API_KEY: "k", INTERVALS_ATHLETE_ID: "i0" };
const NOW = new Date("2026-12-02T10:00:00Z"); // Wednesday, GMT

// Events shaped from the OpenAPI Event schema.
const events = [
  { id: 1, category: "HOLIDAY", name: "Tenerife", start_date_local: "2026-12-20T00:00:00", end_date_local: "2026-12-27T00:00:00", tags: [] },
  { id: 2, category: "RACE_B", name: "Club TT", type: "Ride", start_date_local: "2026-12-12T00:00:00" },
  { id: 3, category: "RACE_A", name: "Big Race", start_date_local: "2026-12-12T00:00:00", uid: "gman-x", external_id: "gman-x", tags: ["g-man"] },
  { id: 4, category: "WORKOUT", name: "Sweet spot", start_date_local: "2026-12-03T00:00:00" },
  { id: 5, category: "PLAN", name: "Base block", start_date_local: "2026-12-03T00:00:00" },
  { id: 6, category: "NOTE", name: "Sore knee", description: "x".repeat(1500), start_date_local: "2026-11-28T00:00:00", tags: ["mine"] },
];

function fake(body: any = events, status = 200) {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    if (url.includes("/events?")) return new Response(JSON.stringify(body), { status });
    return new Response(JSON.stringify(url.includes("/wellness?") ? [] : {}));
  };
  return { fn, urls };
}

describe("get_calendar", () => {
  it("asks for the right dates and categories, and drops WORKOUT and PLAN", async () => {
    const f = fake();
    const r: any = await getCalendar(env, {}, NOW, f.fn, null);
    expect(f.urls).toEqual([
      "https://intervals.icu/api/v1/athlete/i0/events?oldest=2026-11-18&newest=2026-12-30&category=RACE_A,RACE_B,RACE_C,SICK,INJURED,HOLIDAY,NOTE",
    ]);
    expect(r.events.map((e: any) => e.id)).toEqual([6, 2, 3, 1]); // oldest first
    expect(r.count).toBe(4);
  });

  it("keeps uid, external_id and tags, and flags gman-owned entries", async () => {
    const r: any = await getCalendar(env, {}, NOW, fake().fn, null);
    const big = r.events.find((e: any) => e.id === 3);
    expect(big).toMatchObject({ uid: "gman-x", external_id: "gman-x", tags: ["g-man"], gman_owned: true, category: "RACE_A" });
    expect(r.events.find((e: any) => e.id === 2).gman_owned).toBe(false);
    expect(r.events.find((e: any) => e.id === 6).tags).toEqual(["mine"]);
  });

  it("ownership needs a gman- external_id AND the g-man tag; the uid is ignored; key mirrors external_id", () => {
    const m = (extra: any) => mapEvent({ category: "NOTE", start_date_local: "2026-12-01T00:00:00", ...extra });
    expect(m({ tags: ["g-man"] })?.gman_owned).toBe(false); // the tag alone is not enough
    expect(m({ external_id: "gman-x" })?.gman_owned).toBe(false); // nor is the key alone
    expect(m({ uid: "gman-x", tags: ["g-man"] })?.gman_owned).toBe(false); // nor a gman- uid
    const live = m({ uid: "9f3260a0-aa28-4c7a-8d42-77f21a1435be", external_id: "gman-note-2026-12-05-test", tags: ["g-man"] });
    expect(live).toMatchObject({ gman_owned: true, key: "gman-note-2026-12-05-test", uid: "9f3260a0-aa28-4c7a-8d42-77f21a1435be" });
    expect(m({})?.key).toBeUndefined();
  });

  it("cuts very long descriptions", async () => {
    const r: any = await getCalendar(env, {}, NOW, fake().fn, null);
    expect(r.events.find((e: any) => e.id === 6).description).toHaveLength(1001);
  });

  it("an empty calendar is events: []", async () => {
    const res: any = await calendarTool(env, { days_back: 1, days_ahead: 2 }, fake([]).fn, NOW, null);
    expect(res.structuredContent.events).toEqual([]);
    expect(res.structuredContent.calendar_unavailable).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ from: "2026-12-01", to: "2026-12-04" });
    expect(() => z.object(calendarOutput).parse(res.structuredContent)).not.toThrow();
  });

  it("a failed call gives calendar_unavailable and no events key, not an error", async () => {
    const res: any = await calendarTool(env, {}, fake({}, 500).fn, NOW, null);
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent.calendar_unavailable).toBe(true);
    expect("events" in res.structuredContent).toBe(false);
  });

  it("uses Europe/London dates near midnight (summer)", async () => {
    const f = fake([]);
    await getCalendar(env, { days_back: 0, days_ahead: 0 }, new Date("2026-06-15T23:30:00Z"), f.fn, null);
    expect(f.urls[0]).toContain("oldest=2026-06-16&newest=2026-06-16");
  });

  it("is cached: a second call makes no request", async () => {
    const store = new Map<string, string>();
    const cache: any = {
      match: async (k: Request) => (store.has(k.url) ? new Response(store.get(k.url)) : undefined),
      put: async (k: Request, v: Response) => { store.set(k.url, await v.text()); },
    };
    const f = fake();
    await getCalendar(env, {}, NOW, f.fn, cache);
    const again: any = await getCalendar(env, {}, NOW, f.fn, cache);
    expect(f.urls).toHaveLength(1);
    expect(again.events).toHaveLength(4);
  });

  it("does not cache failures", async () => {
    const store = new Map<string, string>();
    const cache: any = { match: async () => undefined, put: async (k: Request, v: Response) => { store.set(k.url, await v.text()); } };
    await getCalendar(env, {}, NOW, fake({}, 500).fn, cache);
    expect(store.size).toBe(0);
  });
});

describe("next race", () => {
  it("picks the earliest race, A before B on the same day, with days_until", async () => {
    const f = fake();
    const r: any = await getNextRace(env, NOW, f.fn, null);
    expect(r).toEqual({ next_race: { name: "Big Race", date: "2026-12-12", category: "RACE_A", days_until: 10 }, days_to_next_race: 10 });
    expect(f.urls[0]).toContain("category=RACE_A,RACE_B,RACE_C");
    expect(f.urls[0]).not.toContain("WORKOUT");
  });

  it("a race today counts (0 days), a race yesterday does not", async () => {
    const today = { category: "RACE_C", name: "Parkrun", start_date_local: "2026-12-02T00:00:00" };
    const past = { category: "RACE_A", name: "Old", start_date_local: "2026-12-01T00:00:00" };
    expect((await getNextRace(env, NOW, fake([past, today]).fn, null) as any).days_to_next_race).toBe(0);
    expect(await getNextRace(env, NOW, fake([past]).fn, null)).toEqual({});
  });

  it("no races: nothing added; failure: calendar_unavailable", async () => {
    expect(await getNextRace(env, NOW, fake([]).fn, null)).toEqual({});
    expect(await getNextRace(env, NOW, fake({}, 503).fn, null)).toEqual({ calendar_unavailable: true });
  });

  it("get_snapshot carries next_race, or calendar_unavailable when the call fails, and still works", async () => {
    const ok: any = await snapshotTool({ ...env, INTERVALS_ATHLETE_ID: "i-ok" }, fake().fn, NOW);
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent.next_race).toMatchObject({ name: "Big Race", days_until: 10 });
    expect(ok.structuredContent.days_to_next_race).toBe(10);
    expect(() => z.object(snapshotOutput).parse(ok.structuredContent)).not.toThrow();

    const bad: any = await snapshotTool({ ...env, INTERVALS_ATHLETE_ID: "i-fail" }, fake({}, 500).fn, NOW);
    expect(bad.isError).toBeUndefined();
    expect(bad.structuredContent.calendar_unavailable).toBe(true);
    expect(bad.structuredContent.next_race).toBeUndefined();
  });
});
