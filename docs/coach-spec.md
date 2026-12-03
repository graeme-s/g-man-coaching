# G Man Coaching: Intervals.icu connector and dashboard spec

Version 3 (3 Dec 2026). Version 2 added the coach's review. This version corrects the spec against what is built; for the exact tool descriptions Claude sees, see [tools.md](tools.md). Items marked "not built" are described here but do not exist.

## Purpose

- Replace the manual copy-and-paste of Intervals.icu snapshots.
- One connector serves both the athlete's dashboard artifact and Claude (the coach), so both see identical numbers.
- The data source is Intervals.icu, with a refresh about every 15 minutes.

## Principles

1. **Reads are free; writes are narrow and switchable.** The read tools only call GET endpoints. Nine write tools exist, each in a group that is switched on by `WRITE_GROUPS` (thresholds, calendar, notes, plan, wellness), with allowlisted fields, a dry run by default and an undo log. Keep the key server-side and never expose it to the dashboard or to Claude. See [tools.md](tools.md).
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
| 5 | Calendar and races (built); write tools: thresholds, calendar entries, activity notes and feedback, subjective wellness, weekly plan (built, with a dry run before each write) |

---

## Connector tools

### `get_snapshot`
Today's overview, and Claude's first call in any chat.

Returns:
- `as_of`, `last_activity_sync`, `last_wellness_sync`
- Fitness: CTL, ATL, form (CTL − ATL), ramp rate per week
- Wellness today: weight, HRV, resting HR, sleep (duration), steps
- **Readiness** (see the section below): baseline, today's value against baseline, and flags
- **Settings:** from intervals.icu sport settings, per sport (VirtualRide, Ride, Run): outdoor `ftp` and `indoor_ftp` separately, LTHR, max HR, HR zones, power zones, W′, sweet spot, threshold pace (Run), when the settings were last updated, plus weight
- `next_race` and `days_to_next_race` from the calendar, and extra wellness fields (sleep score, HRV SDNN, soreness and so on) when today's record has them, with a count of how many of the last 30 days each one has data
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
- **Interval summary** (Intervals' detected intervals, e.g. "2x 7m16s 251w"); with `include_intervals: true`, the full detail of each work interval and group
- **Segment efforts** (e.g. The Grade, Petit KOM): time, average power, average HR and W′ balance; only returned with `include_segments: true`
- With `best_efforts: [seconds, ...]`: the best average power for each duration inside this ride, with HR and decoupling for that stretch
- Source (Zwift, Garmin, HealthFit) and a duplicate flag
- RPE, feel and notes, if logged

`detail: "full"` returns the raw Intervals record.

### `get_activity_window(id, start, end)`
Stats for part of a ride, given as seconds from the start or as a distance range (`unit: "seconds"` or `"metres"`). `end` is optional.

Returns average and normalised power, average and max HR, power:HR, decoupling and duration for that window, taken from Intervals' own `interval-stats` (with W′ balance, max power, intensity and more), or worked out from the ride's data if that can't be read. Windows under 60 s are refused.

Use cases: excluding a post-race cooldown before reading decoupling, and splitting out a climb in a race debrief.

### `list_activities(days = 1..90, type?)`
Summary fields for each activity, with an optional filter by type (one type or a list). Duplicates are excluded by default (`include_duplicates: true` to show them).

### `get_trends(metrics[], days = 1..365)`
For each metric it returns: the daily series, the 7-day average, the 7-day and 28-day change, and the direction (up, down or flat, judged against the flat bands below).

Metrics: form, form as a percentage of CTL (`form_pct`), CTL, ATL, ramp, weight, HRV, resting HR, sleep, eFTP, steps, and `z2_efficiency` (Z2 power:HR of indoor rides with at least 20 minutes in Z2).

### `get_weekly_summary(weeks = 1..26)`
For each ISO week (Monday to Sunday):
- **Session count** (duplicates and walks excluded) and the count by type
- Hours, distance and load, by sport
- Strength sessions (Apple Fitness+ comes through as weight training)
- Time in zone: power zones for indoor rides and HR zones for outdoor rides and runs
- Whether the week hit the session target (default 5) and the current streak of weeks that did
- For the current week, planned against done: the sessions written to the calendar by `write_week_plan`, with anchors done out of anchors planned

### `get_power_curve(windows = [42, 90], durations?)`
Best power for each window at 5 s, 1, 3, 5, 10, 20 and 60 min, plus the date and activity id of each best. Indoor rides only (there's no outdoor power meter).

### Tools added after this spec was first written
Built, and described in full in [tools.md](tools.md):
- Reads: `get_calendar`, `get_aerobic_efficiency`, `get_hr_curve`, `get_run_pace`, `find_similar_efforts`.
- Writes (each in its own switchable group, dry run by default, undo log): `update_threshold_settings`, `add_calendar_event`, `add_activity_note`, `set_activity_feedback`, `set_wellness_notes`, `write_week_plan`, `update_planned_session`, `remove_planned_session`, `undo_last_write`.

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
- `form_high_risk`: form below −30. By default form is read as a percentage of CTL, ((CTL − ATL) / CTL below −30%); in `absolute` mode (`FORM_BAND_MODE`) it is CTL − ATL below −30 points

**Overnight data:** sleep, HRV and resting HR are stored on the wake-up date and usually sync by about 10:00 local. Before 10:00 a missing value is "pending", not a missed night. A flag with no data is unknown and never counts towards the status.

**Status:** green (no flags), amber (one flag), red (two or more flags, or `form_high_risk`).

Claude uses these to decide whether a test or a hard session goes ahead.

---

## Dashboard

The dashboard is a claude.ai artifact on this connector; its code is not in this repository, so the sections below are the design and have not been checked against the live artifact.

### Sections
1. **Readiness tile (new, top):** green, amber or red status, with HRV, resting HR and sleep shown against baseline.
2. **Form:** today's value plus a 90-day line using **Intervals.icu's own bands** (the band edges below are the ones the Worker uses, read as % of CTL by default or as points in `absolute` mode):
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
| Ramp rate | ±1 CTL point per week |
| Steps | ±1,000 per day (7-day average) |
| Z2 efficiency | ±0.03 W/bpm |
| Form (%) | ±5 percentage points |

---

## Decided against (for now)

- **Form forecast:** not built. Planned load is now on the Intervals calendar (current week only), so it is possible, but the forecast itself has not been made.
- **Planned-vs-done compliance:** now built for the current week only (`get_weekly_summary` planned vs done). Later weeks stay in Claude's plan doc.
- **Extra smoothing on CTL and ATL:** they're already averages, so another average would only add lag.
- **Raw data streams by default:** too heavy. `get_activity_window` covers the real needs.

## Phase 2

- **Built:** `get_calendar(days_back, days_ahead)` (races, illness, injury, holidays, notes; planned workouts are deliberately not returned).
- **Built, under other names:** the write tools, as listed above (`write_week_plan` instead of `create_planned_workout`, `add_calendar_event` and `add_activity_note` instead of `add_note`). Confirmation is in two tiers: thresholds and the first plan write need an explicit yes after a dry run; the rest are written, then reported.
- **Not built:** Zwiftracing.app ZRS.
