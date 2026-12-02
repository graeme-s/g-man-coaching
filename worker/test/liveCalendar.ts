// A fake intervals.icu calendar that behaves like the REAL one did on 2 Dec 2026 (see the CONFIRMED lines in calendarwrite.ts):
//   - Intervals ignores any uid we send and assigns its OWN UUID (so a uid we sent would never match later),
//   - external_id and tags are kept as sent,
//   - an event written without end_date_local gets end_date_local = start + 1 day,
//   - upsertOnUid therefore never matches anything: every POST creates a NEW event (a second POST would DUPLICATE).
// Supports: GET list, GET by id (404 when missing), POST single, POST bulk, PUT by id, DELETE by id.
// Not a test file (no ".test"): imported by calendarwrite.test.ts and planwrite.test.ts.
import { shiftDate } from "../src/intervals";

export interface Call { method: string; url: string; body?: any }

export function liveCalendar(initial: any[] = [], opts: { failGet?: boolean; failById?: number; failPost?: number; failPutId?: number; activities?: any[] } = {}) {
  const events: any[] = initial.map((e) => ({ ...e }));
  let nextId = 100;
  const calls: Call[] = [];
  const uuidFor = (id: number) => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
  const create = (body: any) => {
    const id = nextId++;
    const { uid: _ignored, ...rest } = body; // a uid we send is thrown away
    const start = String(rest.start_date_local).slice(0, 10);
    const e = { id, uid: uuidFor(id), ...rest, end_date_local: rest.end_date_local ?? `${shiftDate(start, 1)}T00:00:00` };
    events.push(e);
    return e;
  };
  const fetchFn = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const u = new URL(url);
    const idMatch = /\/events\/(\d+)$/.exec(u.pathname);
    if (method === "GET") {
      if (u.pathname.endsWith("/activities")) return new Response(JSON.stringify(opts.activities ?? []));
      if (idMatch) {
        if (opts.failById) return new Response("x", { status: opts.failById });
        const e = events.find((x) => x.id === Number(idMatch[1]));
        return e ? new Response(JSON.stringify(e)) : new Response("not found", { status: 404 });
      }
      if (opts.failGet) return new Response("x", { status: 500 });
      const q = u.searchParams;
      const cats = q.get("category")?.split(",");
      return new Response(JSON.stringify(events.filter((e) =>
        e.start_date_local.slice(0, 10) >= q.get("oldest")! && e.start_date_local.slice(0, 10) <= q.get("newest")! && (!cats || cats.includes(e.category)))));
    }
    if (method === "POST" && u.pathname.endsWith("/events/bulk")) {
      if (opts.failPost) return new Response("no", { status: opts.failPost });
      return new Response(JSON.stringify(body.map(create)));
    }
    if (method === "POST") {
      if (opts.failPost) return new Response("no", { status: opts.failPost });
      return new Response(JSON.stringify(create(body)));
    }
    if (method === "PUT" && idMatch) {
      if (opts.failPutId === Number(idMatch[1])) return new Response("no", { status: 422 });
      const at = events.findIndex((e) => e.id === Number(idMatch[1]));
      if (at < 0) return new Response("not found", { status: 404 });
      const { uid: _ignored, ...rest } = body;
      events[at] = { ...events[at], ...rest };
      return new Response(JSON.stringify(events[at]));
    }
    if (method === "DELETE" && idMatch) {
      const at = events.findIndex((e) => e.id === Number(idMatch[1]));
      if (at >= 0) events.splice(at, 1);
      return new Response("{}");
    }
    return new Response("?", { status: 400 });
  };
  return { fetchFn, calls, events, writes: () => calls.filter((c) => c.method !== "GET") };
}

// The LIVE event as get_calendar showed it on 2 Dec 2026 (the "test" note written by the first live add_calendar_event).
export const LIVE_TEST_NOTE = {
  id: 163293476, uid: "9f3260a0-aa28-4c7a-8d42-77f21a1435be", external_id: "gman-note-2026-12-05-test", category: "NOTE",
  start_date_local: "2026-12-05T00:00:00", end_date_local: "2026-12-06T00:00:00", name: "test", tags: ["g-man"],
};

// The undo-log entry the OLD code wrote for that live write: it logged BEFORE writing, so no event id; new.uid = new.external_id = the key.
export const OLD_LOG_ENTRY_FOR_LIVE_NOTE = {
  tool: "add_calendar_event", time: "2026-12-02T08:00:00.000Z", group: "calendar",
  endpoint: { method: "POST", path: "athlete/i0/events", query: { upsertOnUid: true } },
  previous: {},
  new: {
    category: "NOTE", start_date_local: "2026-12-05T00:00:00", name: "test",
    uid: "gman-note-2026-12-05-test", external_id: "gman-note-2026-12-05-test", tags: ["g-man"],
  },
  before_record: null, undoable: true,
};
