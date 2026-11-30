# G Man Coaching: Intervals.icu connector and dashboard spec

Version 2 (30 Nov 2026). This version adds the coach's review to the original draft.

## Purpose

- Replace the manual copy-and-paste of Intervals.icu snapshots.
- One connector serves both the athlete's dashboard artifact and Claude (the coach), so both see identical numbers.
- The data source is Intervals.icu, with a refresh about every 15 minutes.

## Principles

1. **Read-only in phase 1.** The Intervals.icu API key can write as well as read, so the connector must only implement GET calls. Keep the key server-side and never expose it to the dashboard or to Claude.
2. **Curated, not raw.** Tools return the fields listed in this spec, with empty fields stripped. The full raw record is available only on request (`detail: "full"`).
3. **Duplicates are handled at the source.** Every tool excludes flagged duplicates from totals and trends (see below).
4. **Use local time.** All timestamps are Europe/London local time, and every response carries an `as_of` timestamp.
5. **Show freshness.** Responses include the last sync time for activities and for wellness, so late data isn't mistaken for missing data.

---

## Build order

| Phase | Item |
|---|---|
| 1 | Duplicate detection; readiness baseline and flags; current FTP and zone settings |
| 2 | Curated activity summary with intervals and segments; clipped window stats |
| 3 | Weekly totals with session count; power curve |
| 4 | Dashboard changes: Intervals' form bands, consistency panel, readiness tile, freshness |
| 5 (later) | Calendar and races; then write tools (planned workouts), with confirmation before each write |

---

## Connector tools

### `get_snapshot`
Today's overview, and Claude's first call in any chat.

Returns:
- `as_of`, `last_activity_sync`, `last_wellness_sync`
- Fitness: CTL, ATL, form (CTL − ATL), ramp rate per week
- Wellness today: weight, HRV, resting HR, sleep (duration), steps
- **Readiness** (see the section below): baseline, today's value against baseline, and flags
- **Settings:** FTP by sport type (VirtualRide, Ride, Run), LTHR, max HR, HR zones, power zones, weight
- Activities from the last 14 days (summary fields only, duplicates excluded)
- `possible_duplicates`: a list of flagged activities with the load each one adds, so the athlete knows to delete them

### `get_activity(id | "latest", detail = "summary" | "full")`
Replaces `get_latest_activity`.

Summary fields:
- Name, type, start time (local), moving time, distance, elevation
- Average and normalised power, intensity factor, variability index, load (power and HR), eFTP
- Average and max HR, cadence
- Decoupling, power:HR (efficiency factor), W′ max depletion, joules above FTP
- Time in zone: power zones (indoor) and HR zones
- **Interval summary** (Intervals' detected intervals, e.g. "2x 7m16s 251w")
- **Segment efforts** (e.g. The Grade, Petit KOM): time, average power, average HR
- Source (Zwift, Garmin, HealthFit) and a duplicate flag
- RPE, feel and notes, if logged

`detail: "full"` returns the raw Intervals record.

### `get_activity_window(id, start, end)`
Stats for part of a ride, given as seconds from the start or as a distance range.

Returns average and normalised power, average and max HR, power:HR, decoupling and duration for that window.

Use cases: excluding a post-race cooldown before reading decoupling, and splitting out a climb in a race debrief.

### `list_activities(days = 1..90, type?)`
Summary fields for each activity, with an optional filter by type. Duplicates are excluded by default (`include_duplicates: true` to show them).

### `get_trends(metrics[], days = 1..365)`
For each metric it returns: the daily series, the 7-day average, the 7-day and 28-day change, and the direction (up, down or flat, judged against the flat bands below).

Metrics: form, CTL, ATL, ramp, weight, HRV, resting HR, sleep, eFTP, steps.

### `get_weekly_summary(weeks = 1..26)`
For each ISO week (Monday to Sunday):
- **Session count** (duplicates and walks excluded) and the count by type
- Hours, distance and load, by sport
- Strength sessions (Apple Fitness+ comes through as weight training)
- Time in zone: power zones for indoor rides and HR zones for outdoor rides and runs
- Whether the week hit the session target (default 5) and the current streak of weeks that did

### `get_power_curve(windows = [42, 90])`
Best power for each window at 5 s, 1 min, 5 min, 20 min and 60 min, plus the date each best was set. Indoor rides only (there's no outdoor power meter).

---

## Duplicate detection

**Problem:** HealthFit (via the Apple Watch) creates a second activity for each Zwift and Garmin ride. Examples include "Indoor Cycling" alongside Zwift races and "Outdoor Cycling" alongside Garmin rides. These carry their own load (one added 22 load and inflated fatigue on 25 Nov).

**Rule:** flag an activity as a probable duplicate when:
- its time overlaps another activity's by more than 50%, **and**
- its source is HealthFit (OAuth client) or it has HR only with no power or GPS, while the other activity has power or GPS.

**Handling:** exclude it from all totals, trends and session counts, and list it in `possible_duplicates` with its load. Never delete automatically.

---

## Readiness

**Baseline:**
- HRV: 60-day mean and normal range (mean ± 1 SD), plus the 7-day average
- Resting HR: 60-day mean, plus the 7-day average

**Flags** (these match the athlete's training rules):
- `hrv_low`: today's HRV is below the normal range
- `rhr_up`: resting HR is 5+ bpm above baseline on two consecutive days
- `short_sleep`: under 6 h last night
- `form_high_risk`: form below −30

**Status:** green (no flags), amber (one flag), red (two or more flags, or `form_high_risk`).

Claude uses these to decide whether a test or a hard session goes ahead.

---

## Dashboard

### Sections
1. **Readiness tile (new, top):** green, amber or red status, with HRV, resting HR and sleep shown against baseline.
2. **Form:** today's value plus a 90-day line using **Intervals.icu's own bands** (confirm the exact values against Intervals):
   - Transition: above +20
   - Fresh: +5 to +20
   - Grey zone: −10 to +5
   - **Optimal (training): −30 to −10**
   - High risk: below −30

   *Why:* the draft coloured anything below −10 red, which would make normal productive training weeks look dangerous.
3. **Fitness and fatigue:** CTL and ATL lines exactly as Intervals supplies them, with no extra smoothing. Ramp rate underneath.
4. **Consistency panel (new):** sessions this week against the target (e.g. 3/5), the last 8 weeks as bars, and the current streak of weeks that hit the target.
5. **Body and recovery tiles:** weight, HRV, resting HR and sleep as faint daily dots with a 7-day average line. The arrow comes from the 28-day change in that average. eFTP is drawn as a step line. Steps are today only.
6. **Power curve (new, small):** 1, 5 and 20 min bests over 42 days against 90 days.
7. **Recent activities (last 14 days):** distance, time, average HR, load, eFTP and an HR-zone bar. Duplicates are hidden, with a small "1 possible duplicate" notice if any exist.
8. **Footer:** last sync times for activities and for wellness.

### Flat bands (28-day change)

| Metric | Flat band |
|---|---|
| Form | ±5 |
| CTL | ±3 |
| ATL | ±5 |
| Weight | ±0.5 kg |
| HRV | ±3 ms |
| Resting HR | ±2 bpm |
| Sleep | ±20 min |
| eFTP | ±2% |

---

## Decided against (for now)

- **Form forecast:** planned load isn't in Intervals, so it would be guesswork.
- **Planned-vs-done compliance:** the plan lives in Claude docs, not the Intervals calendar. Revisit if workouts move into the Intervals calendar.
- **Extra smoothing on CTL and ATL:** they're already averages, so another average would only add lag.
- **Raw data streams by default:** too heavy. `get_activity_window` covers the real needs.

## Phase 2 (later)

- `get_calendar(from, to)`: races, planned workouts and notes from the Intervals calendar.
- Write tools (`create_planned_workout`, `add_note`): a separate tool group, with each write confirmed by the athlete before it happens.
- Zwiftracing.app ZRS, if an API is available.
