# G Man Coaching: Intervals.icu API wish list (coach)

> **Archived 3 Dec 2026: all 17 items below are delivered and live.** This is the planning document as it was; for what exists now, see [docs/tools.md](../tools.md). Delivery status:

| # | Item | Delivered as | Issue | PR |
|---|---|---|---|---|
| 1 | get_activity_window on interval-stats | `get_activity_window` | [#46](https://github.com/graeme-s/g-man-coaching/issues/46) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68) |
| 2 | Settings from sport-settings | `get_snapshot settings` | [#45](https://github.com/graeme-s/g-man-coaching/issues/45) | [#66](https://github.com/graeme-s/g-man-coaching/pull/66) |
| 3 | Aerobic efficiency (power-HR curve) | `get_aerobic_efficiency` | [#51](https://github.com/graeme-s/g-man-coaching/issues/51) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68) |
| 4 | z2_efficiency trend | `get_trends z2_efficiency` | [#50](https://github.com/graeme-s/g-man-coaching/issues/50) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68) |
| 5 | Full interval detail | `get_activity include_intervals` | [#48](https://github.com/graeme-s/g-man-coaching/issues/48) | [#66](https://github.com/graeme-s/g-man-coaching/pull/66) |
| 6 | Segments via interval-stats | `get_activity include_segments` | [#47](https://github.com/graeme-s/g-man-coaching/issues/47) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68) |
| 7 | Best efforts inside one ride | `get_activity best_efforts` | [#49](https://github.com/graeme-s/g-man-coaching/issues/49) | [#66](https://github.com/graeme-s/g-man-coaching/pull/66) |
| 8 | Calendar read, days to next race | `get_calendar, get_snapshot next_race` | [#52](https://github.com/graeme-s/g-man-coaching/issues/52) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68) |
| 9 | Extra wellness fields | `get_snapshot wellness + wellness_fields_available` | [#53](https://github.com/graeme-s/g-man-coaching/issues/53) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68) |
| 10 | HR curve | `get_hr_curve` | [#58](https://github.com/graeme-s/g-man-coaching/issues/58) | [#79](https://github.com/graeme-s/g-man-coaching/pull/79) |
| 11 | Interval search | `find_similar_efforts` | [#59](https://github.com/graeme-s/g-man-coaching/issues/59) | [#79](https://github.com/graeme-s/g-man-coaching/pull/79) |
| 12 | Run pace curves and best efforts | `get_run_pace` | [#60](https://github.com/graeme-s/g-man-coaching/issues/60) | [#79](https://github.com/graeme-s/g-man-coaching/pull/79) |
| 13 | Weekly plan on the calendar | `write_week_plan, update_planned_session, remove_planned_session` | [#56](https://github.com/graeme-s/g-man-coaching/issues/56) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68), [#77](https://github.com/graeme-s/g-man-coaching/pull/77), [#78](https://github.com/graeme-s/g-man-coaching/pull/78) |
| 14 | Calendar entries for context | `add_calendar_event` | [#55](https://github.com/graeme-s/g-man-coaching/issues/55) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68), [#69](https://github.com/graeme-s/g-man-coaching/pull/69) |
| 15 | Threshold settings after a test | `update_threshold_settings` | [#54](https://github.com/graeme-s/g-man-coaching/issues/54) | [#66](https://github.com/graeme-s/g-man-coaching/pull/66), [#67](https://github.com/graeme-s/g-man-coaching/pull/67) |
| 16 | Activity notes, RPE, feel, tags | `add_activity_note, set_activity_feedback` | [#63](https://github.com/graeme-s/g-man-coaching/issues/63) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68), [#74](https://github.com/graeme-s/g-man-coaching/pull/74) |
| 17 | Subjective wellness | `set_wellness_notes` | [#64](https://github.com/graeme-s/g-man-coaching/issues/64) | [#68](https://github.com/graeme-s/g-man-coaching/pull/68), [#75](https://github.com/graeme-s/g-man-coaching/pull/75) |


Version 3 (1 Dec 2026). Adds the data ownership principle and two more write tools (#16, #17).

## Data ownership principle (agreed 1 Dec 2026)

> **Data a device can push to Intervals automatically, the athlete's devices push. Data we discuss, or that Claude works out or creates, Claude writes to Intervals.**

| Owner | Examples | Rule |
|---|---|---|
| **Devices** (Zwift, Garmin, Apple Health via HealthFit) | Activities and their files; weight, HRV, resting HR, sleep, steps | Claude **never** writes these fields. |
| **Claude** (from conversation or analysis) | The week's plan; illness, injury, holidays, notes; races; thresholds from a test; race debriefs; RPE and feel the athlete reports; subjective wellness (soreness, motivation, "felt run down"); tags | Claude writes these to Intervals as part of the conversation, then says what it wrote. |

This makes Intervals the single record. The dashboard, the connector and Intervals' own charts all show the same thing, including context that used to live only in chat.

Based on the Intervals.icu OpenAPI spec Based on the Intervals.icu OpenAPI spec (`openapi-spec.json`): all GET endpoints, the relevant schemas, and the event and sport-settings write endpoints.

- **Part A (items 1–12): reads.** GET only, and fits the current read-only connector.
- **Part B (items 13–17): writes.** A small, tightly limited set of write tools, agreed in principle. They should be built after Part A's high-priority items and only with the guardrails in B0.

Paths are relative to `https://intervals.icu`. `{id}` is the athlete id unless noted.

---

## Summary

| # | Priority | Change | Endpoint |
|---|---|---|---|
| 1 | **High** | Rebuild `get_activity_window` on Intervals' own window stats | `GET /api/v1/activity/{id}/interval-stats` |
| 2 | **High** | Read settings directly (FTP, indoor FTP, LTHR, zones) | `GET /api/v1/athlete/{athleteId}/sport-settings` |
| 3 | **High** | Aerobic efficiency: HR at a given power, compared across date ranges | `GET /api/v1/athlete/{id}/power-hr-curve` |
| 4 | **High** | Aerobic efficiency trend from each ride's Z2 power:HR | `icu_power_hr_z2` on activities (already fetched) |
| 5 | Medium | Full interval detail for an activity | `GET /api/v1/activity/{id}/intervals` |
| 6 | Medium | Segment stats from Intervals' segment list + window stats | `GET /api/v1/activity/{id}/segments` + #1 |
| 7 | Medium | Best efforts inside one ride (e.g. best 20 min of a race) | `GET /api/v1/activity/{id}/best-efforts` |
| 8 | Medium | Races, illness and holidays from the calendar | `GET /api/v1/athlete/{id}/events{format}` |
| 9 | Medium | Extra wellness fields, passed through when present | `GET /api/v1/athlete/{id}/wellness{ext}` |
| 10 | Low | HR curve, to check LTHR changes against history | `GET /api/v1/athlete/{id}/hr-curves{ext}` |
| 11 | Low | Find similar past efforts (e.g. every 20-min threshold effort) | `GET /api/v1/athlete/{id}/activities/interval-search` |
| 12 | Low (when running resumes) | Run best efforts and pace curve | `GET /api/v1/athlete/{id}/pace-curves{ext}`, `.../activity-pace-curves{ext}` |
| 13 | **Write, High** | Write the week's training plan to the calendar at the start of each week (current week only) | `POST /api/v1/athlete/{id}/events/bulk`, `PUT`/`DELETE .../events/{eventId}` |
| 14 | **Write, Medium** | Add illness, injury, holiday, notes and races when the athlete mentions them | `POST /api/v1/athlete/{id}/events` |
| 15 | **Write, Medium** | Update FTP, indoor FTP, LTHR and max HR after a test | `PUT /api/v1/athlete/{athleteId}/sport-settings/{id}` |
| 16 | **Write, Medium** | Race debriefs and notes as activity comments; RPE, feel and tags | `POST /api/v1/activity/{id}/messages`, `PUT /api/v1/activity/{id}` |
| 17 | **Write, Medium** | Subjective wellness the athlete reports (soreness, motivation, comments) | `PUT /api/v1/athlete/{id}/wellness/{date}` |

---

# Part A: reads

## 1. `get_activity_window` → `interval-stats` (High)

**Endpoint:** `GET /api/v1/activity/{id}/interval-stats?start_index=&end_index=`
**Returns:** an `Interval` object for that slice of the ride.

**Why:** Intervals calculates window stats itself, so there's no need to download second-by-second data and crunch it in the Worker. That removes the Cloudflare CPU-limit risk, and the numbers will match what Intervals shows exactly.

**Fields to return** (from the `Interval` schema):
- `moving_time`, `elapsed_time`, `distance`, `total_elevation_gain`, `average_gradient`
- `average_watts`, `weighted_average_watts` (NP), `max_watts`, `average_watts_kg`, `intensity`, `training_load`, `joules`, `joules_above_ftp`
- `average_heartrate`, `min_heartrate`, `max_heartrate`, `decoupling`
- `wbal_start`, `wbal_end` (W′ balance at the start and end, which shows how deep an effort went)
- `average_cadence`, `zone`

**Notes:**
- `start_index` and `end_index` are points in the data, not seconds. Zwift files record at 1 Hz, so they're about equal to seconds, but convert using the `time` stream if a file has gaps or a different recording rate.
- Keep the existing tool inputs (seconds or metres) and convert them to indices inside the Worker.

---

## 2. Settings → `sport-settings` (High)

**Endpoint:** `GET /api/v1/athlete/{athleteId}/sport-settings` (or `/sport-settings/{id}` with an activity type, e.g. `Ride`)

**Why:**
- At the moment settings come from the latest activity of each type, so outdoor FTP only updates after an outdoor ride, and LTHR changes (like tonight's 161 → 163) lag.
- The schema has **separate `ftp` and `indoor_ftp` fields**. This is probably the cause of the 263 (outdoor) vs 257 (indoor) mismatch. Report both.

**Fields to return:** `types`, `ftp`, `indoor_ftp`, `w_prime`, `p_max`, `lthr`, `max_hr`, `power_zones`, `power_zone_names`, `hr_zones`, `hr_zone_names`, `sweet_spot_min`, `sweet_spot_max`, `threshold_pace` (Run), `updated`.

Also show `updated`, so a recent change (e.g. after Thursday's FTP test) can be seen.

---

## 3. Aerobic efficiency: power vs HR curve (High)

**Endpoint:** `GET /api/v1/athlete/{id}/power-hr-curve?start=&end=&type=VirtualRide`
**Returns:** `PowerHRCurve`: `minWatts`, `maxWatts`, `bucketSize`, then arrays `bpm`, `cadence` and `minutes` (one entry per power bucket), plus `lthr`, `max_hr` and `ftp`.

**Why:** this is the best measure of whether aerobic fitness is improving. The question it answers is "what is my HR at 175–185 W, and is it falling?"

**Proposed tool:** `get_aerobic_efficiency(windows = [28, 90])`
- Call the endpoint once for each window (e.g. last 28 days, and the 28 days before that).
- Return HR at a few fixed power buckets: **150, 175, 200 and 225 W**, with the minutes of data behind each. Ignore buckets with under about 10 minutes of data.
- Return the change in bpm at each bucket between windows. A lower HR at the same power is improvement.

**Dashboard:** an "HR at 175 W" tile with its 28-day change.

---

## 4. Aerobic efficiency trend from activities (High, cheap)

**Source:** `icu_power_hr_z2` and `icu_power_hr_z2_mins` on each activity. These are already in the activity records the connector fetches.

**Proposed:** add `z2_efficiency` to `get_trends`.
- One value per ride: `icu_power_hr_z2` (watts per bpm in Z2).
- Only include rides with `icu_power_hr_z2_mins` ≥ 20 and a power stream (indoor only).
- Show a 7-day average line and the 28-day change, with a flat band of ±0.03 W/bpm.

**Reference values:** 23 Nov 1.34 (only 8 Z2 minutes, so excluded by the rule), 29 Nov 1.38 (26 min).

---

## 5. Full interval detail (Medium)

**Endpoint:** `GET /api/v1/activity/{id}/intervals`
**Returns:** `IntervalsDTO`, with `icu_intervals` (an array of `Interval`) and `icu_groups`.

**Why:** the summary strings (e.g. "2x 7m16s 251w") hide the detail. For FTP tests and structured sessions I need each interval's power, HR, decoupling and W′ balance.

**Proposed:** add `include_intervals: true` to `get_activity`, returning for each work interval: `label`, `type`, `start_time`, `moving_time`, `average_watts`, `weighted_average_watts`, `intensity`, `average_heartrate`, `max_heartrate`, `decoupling`, `wbal_start`, `wbal_end`, `zone`.

---

## 6. Segments via Intervals (Medium)

**Endpoint:** `GET /api/v1/activity/{id}/segments`
**Returns:** `IcuSegment[]`: `id`, `name`, `segment_id`, `start_index`, `end_index`, `starred`.

**Proposed:** keep the current segment output, but calculate each segment's stats with **#1 (`interval-stats`)** using its start and end indices, instead of from raw data. That gives the same numbers as the Intervals website, plus W′ balance at the start and end of each segment, which is useful for climbs.

---

## 7. Best efforts inside one ride (Medium)

**Endpoint:** `GET /api/v1/activity/{id}/best-efforts?stream=watts&duration=1200&count=1`
**Returns:** `BestEfforts` → `efforts[]`: `start_index`, `end_index`, `average`, `duration`, `distance`.

**Proposed:** `get_activity(..., best_efforts: [60, 300, 1200])` returns the best 1, 5 and 20 minutes of that ride. Pass each one's indices to #1 to add HR and decoupling.

**Use:** "your best 20 minutes in tonight's race was X W at Y bpm", which can be checked straight against FTP and LTHR.

---

## 8. Calendar: races, illness and holidays (Medium)

**Endpoint:** `GET /api/v1/athlete/{id}/events{format}?oldest=&newest=&category=RACE_A,RACE_B,RACE_C,SICK,INJURED,HOLIDAY,NOTE`
**Returns:** `Event[]`. The fields needed are `id`, `start_date_local`, `end_date_local`, `category`, `name`, `description`, `type`, `tags`.

**Proposed tool:** `get_calendar(days_back = 14, days_ahead = 28)`
- Races, with a "days until next race" value in `get_snapshot` (e.g. ZRL Tuesdays).
- `SICK`, `INJURED` and `HOLIDAY` entries, so that gaps in training and drops in fitness have context (e.g. the illness week of 2 Nov).
- `NOTE` entries, for anything the athlete writes on the calendar.

**Not wanted:** `WORKOUT` and `PLAN` (the plan lives in Claude docs), or any write.

---

## 9. Extra wellness fields (Medium)

**Endpoint:** `GET /api/v1/athlete/{id}/wellness{ext}`, already used. Just add fields.

The `Wellness` schema supports more than the five we use. Pass these through **only when present** (empty fields stripped, as now):

| Field | Why |
|---|---|
| `avgSleepingHR` | A good overnight fatigue signal. Add it to readiness if it's populated regularly. |
| `sleepScore`, `sleepQuality` | Sleep is the main limiter, so quality matters as well as duration. |
| `hrvSDNN` | A second HRV measure, if Apple Health supplies it. |
| `respiration`, `spO2` | Early warning of illness. |
| `readiness` | The device's own readiness score, if supplied. |
| `soreness`, `fatigue`, `stress`, `mood`, `motivation`, `injury` | Only useful if the athlete logs them. Pass them through, but don't build on them yet. |
| `comments` | Free-text notes for the day. |
| `vo2max` | An occasional trend, if supplied. |

**First step:** report which of these actually have data in the last 30 days, then decide what goes into readiness.

---

## 10. HR curve (Low)

**Endpoint:** `GET /api/v1/athlete/{id}/hr-curves{ext}?type=VirtualRide&curves=42d,90d`
**Returns:** `HRCurve`: `secs`, `values`, plus the activity each best came from.

**Use:** best sustained HR at 5, 20 and 60 minutes. When Intervals changes LTHR automatically (as it did tonight, 161 → 163), I can check it against history.

---

## 11. Interval search (Low)

**Endpoint:** `GET /api/v1/athlete/{id}/activities/interval-search?minSecs=1080&maxSecs=1500&minIntensity=90&maxIntensity=110&limit=20`
**Returns:** activities containing matching intervals.

**Use:** list every roughly 20-minute effort at threshold (FTP tests, The Grade, Spiral Summit) to compare them over time.

---

## 12. Running (Low, when running resumes)

- `GET /api/v1/athlete/{id}/pace-curves{ext}?type=Run`: best pace curve.
- `GET /api/v1/athlete/{id}/activity-pace-curves{ext}?distances=5000`: best 5 km efforts, for parkrun.
- `threshold_pace` from #2.

---

## Checked and not needed

| Endpoint | Reason |
|---|---|
| `/athlete/{id}/fitness-model-events` | It only returns fitness-calculation settings (`FITNESS_DAYS`, `SET_FITNESS`, `SET_EFTP`), not FTP or LTHR history. (This corrects my earlier note.) |
| `/athlete/{id}/athlete-summary{ext}` | Intended for coaches following several athletes. Our own `get_weekly_summary` has the session-count rules we want. |
| `/activity/{id}/streams{ext}` | Replaced by `interval-stats` (#1). Keep only as a fallback. |
| `/activity/{id}/power-vs-hr`, `power-histogram`, `hr-histogram` | Interesting, but #3 and the zone times cover the need. |
| `/activity/{id}/sft-analysis` | No sub-max fatigue tests in use. |
| Workouts, folders, training plan, routes, gear, weather, chats, groups, custom items, connections | Not part of coaching decisions. |
| All other PUT, POST and DELETE | Out of scope. Only the writes in Part B, with its guardrails. |

---

# Part B: writes

## B0. Guardrails (apply to every write tool)

1. **Narrow tools only.** Each tool does one job, with an allowlist of categories and fields. There is no general "write anything" tool.
2. **Two tiers of confirmation**, following the ownership principle:
   - **Write, then tell (no prompt):** calendar context (#14), activity notes, RPE, feel and tags (#16), subjective wellness (#17), and moving or removing a planned session the athlete has said they're skipping (#13). These are low impact, and the conversation itself is the agreement. Claude writes them and states what it wrote in one line (e.g. "Added SICK, 2–6 Nov").
   - **Confirm first:** threshold settings (#15), because they change every zone and load calculation from then on, and the initial write of a week's plan (#13). The plan is agreed in the weekly chat, and that agreement is the confirmation.
   - Everything in either tier is in the undo log.
3. **Ownership.** Every event Claude creates carries:
   - `external_id` = `gman-<ISO week>-<day>-<slug>` (e.g. `gman-2026-W49-thu-ftp-test`), and
   - the tag `g-man`.

   Edit and delete tools **refuse any event without the `gman-` prefix**, so the athlete's own entries and races are never changed.
4. **Undo log.** The Worker stores every write (time, tool, before and after values, event ids) in KV. Add `undo_last_write` to reverse the most recent write. *(Superseded, see decision 8: the log is a Durable Object.)*
5. **Least privilege.** Prefer OAuth (bearer token) with only calendar and settings write permissions over the all-access API key. If the API key has to be used, the Worker still only exposes these endpoints.
6. **Banned endpoints.** These are never called: range delete `DELETE /api/v1/athlete/{id}/events` (deletes everything between two dates), `DELETE`/`POST .../sport-settings`, activity and wellness writes, `mark-done`, `apply-plan`.
7. **Dry run.** Every write tool accepts `dry_run: true`, which returns exactly what would be sent without sending it. Claude uses this to show the confirmation.

---

## 13. Weekly training plan on the calendar (High)

**When:** once a week, at the start of the weekly coaching chat. **Only the current Monday–Sunday week** goes on the calendar. Later weeks stay in Claude's plan doc and are not written ahead of time.

**Endpoints:**
- Create: `POST /api/v1/athlete/{id}/events/bulk?upsert=true`. Upsert on `external_id` makes it safe to re-run (re-sending the week updates rather than duplicates).
- Edit or move one event: `PUT /api/v1/athlete/{id}/events/{eventId}`
- Remove one event: `DELETE /api/v1/athlete/{id}/events/{eventId}` (only `gman-` events)
- Read back: `GET /api/v1/athlete/{id}/events{format}` (as #8)

**What goes on the calendar:**

| Session kind | Event `category` | Notes |
|---|---|---|
| **Anchor sessions** (race prep, FTP test, key ride) | `WORKOUT` | Counts towards planned vs done. Structured where useful (FTP test, intervals); Z2 rides as duration plus HR target in the description. |
| **Bonus sessions** (easy spin, strength, optional run) | `NOTE` | Deliberately **not** `WORKOUT`, so skipping one is never shown as "missed". |
| Races | Left alone if the athlete already has them; otherwise `RACE_B`/`RACE_C` via #14. | |

**Fields to set:** `category`, `start_date_local`, `type` (e.g. `VirtualRide`, `Ride`, `WeightTraining`, `Run`), `name`, `description` (targets in plain English, e.g. "Z2, HR 130–138, Maria group"), `moving_time` (planned duration), `indoor`, `external_id`, `tags: ["g-man"]`. For structured workouts, `workout_doc` / description in Intervals' workout text format.

**Skipped sessions:** follow the "skip it, never double up" rule. When the athlete skips an anchor session, Claude **moves or removes** it (with confirmation) rather than leaving it to show as missed. The calendar shows the current plan, not a record of what was missed. This protects against the guilt spiral seen after missed sessions.

**Device sync:** planned workouts may sync to Zwift or Garmin, depending on the athlete's Intervals connections (the `Event` schema has `push_errors`). Confirm with one test workout before relying on it. If sync works, structured sessions like the FTP test arrive ready to ride.

**What it enables:**
- Planned vs done in `get_weekly_summary` (anchors done out of anchors planned).
- The form forecast, deferred in the spec until now, becomes possible once planned load is in Intervals.
- Dashboard: "This week" panel listing the anchor sessions and their status.

**Tools:**
- `write_week_plan(week, sessions[], dry_run)`: bulk upsert of the current week only. Refuses any date outside the current week.
- `update_planned_session(external_id, changes, dry_run)`: move date, change duration or targets. `gman-` events only.
- `remove_planned_session(external_id, dry_run)`: `gman-` events only.

---

## 14. Calendar entries for context (Medium)

**Endpoint:** `POST /api/v1/athlete/{id}/events`

**Tool:** `add_calendar_event(category, start_date, end_date?, name, description?, dry_run)`

**Allowed categories:** `SICK`, `INJURED`, `HOLIDAY`, `NOTE`, `RACE_A`, `RACE_B`, `RACE_C`. Anything else is refused.

**Use:** when the athlete says "I've been ill since Tuesday" or "we're away 20–27 Dec", Claude adds it (after confirmation). Trends, readiness and the dashboard then have context for gaps and dips, read back via #8.

These events also get a `gman-` external_id and the `g-man` tag, so they can be edited or removed with the same ownership rule.

---

## 15. Threshold settings after a test (Medium)

**Endpoint:** `PUT /api/v1/athlete/{athleteId}/sport-settings/{id}?recalcHrZones=true` (`id` = the settings id or activity type, e.g. `Ride`)

**Tool:** `update_threshold_settings(sport, ftp?, indoor_ftp?, lthr?, max_hr?, dry_run)`

**Allowed fields:** only `ftp`, `indoor_ftp`, `lthr` and `max_hr`. Everything else in the settings is left untouched.

**Rules:**
- Read the current settings first (#2) and show before and after values in the confirmation.
- `recalcHrZones=true` when LTHR or max HR changes, so the HR zones follow.
- Refuse a change of more than ±15% in one step as a likely typo (override only by explicit confirmation).
- The confirmation reminds the athlete that **Zwift, Garmin and Strava still need updating by hand**.

**First use:** after the FTP test (w/c 30 Nov). This also fixes the outdoor `ftp` (263) vs `indoor_ftp` (257) mismatch.

---

## 16. Activity notes, RPE, feel and tags (Medium)

**Endpoints:**
- `POST /api/v1/activity/{id}/messages`: add a comment to an activity. Used for **race debriefs and session notes**, e.g. "Caught out at first sprint; went deep over Petit KOM summit; 26/59, 2nd team score. Fix: be in position before the first sprint arch."
- `PUT /api/v1/activity/{id}`: **only** `icu_rpe`, `feel` and `tags`.

**Tools:**
- `add_activity_note(activity_id, text)`: a debrief or note as a comment. Comments are added, never edited, so nothing the athlete wrote is overwritten.
- `set_activity_feedback(activity_id, rpe?, feel?, add_tags?[])`: when the athlete reports how a session felt ("that was a 9", "legs were dead"). Tags are added to existing tags, never replacing them. Suggested tags: `race`, `ftp-test`, `race-debrief`, `z2`, `bikepacking`.

**Never changed:** the activity `name`, `description` (these come from Zwift, Strava and Garmin), type, streams, intervals or files.

**What it enables:** `GET .../activities/search` by tag (e.g. every `ftp-test`), and debriefs that show alongside the ride in Intervals and on the dashboard, instead of being buried in chat.

---

## 17. Subjective wellness (Medium)

**Endpoint:** `PUT /api/v1/athlete/{id}/wellness/{date}`, sending **only** the allowed fields (a partial update; nothing else in the record is touched).

**Tool:** `set_wellness_notes(date, soreness?, fatigue?, stress?, mood?, motivation?, injury?, comments?)`

**Allowed fields:** `soreness`, `fatigue`, `stress`, `mood`, `motivation`, `injury`, `comments`. Use Intervals' own scales for the number fields (check the scale against the API before building). `comments` is free text, and Claude adds to it rather than replacing what's there.

**Never written:** `weight`, `restingHR`, `hrv`, `hrvSDNN`, `sleepSecs`, `sleepScore`, `sleepQuality`, `avgSleepingHR`, `steps`, `spO2`, `respiration` and any other field a device supplies.

**Use:** when the athlete says "feeling run down", "calf is tight" or "really motivated today", Claude records it on the right day. Readiness can later use these alongside HRV and resting HR, and patterns become visible (e.g. low motivation before missed weeks).

---

## Not to be written (kept manual)

| Action | Reason |
|---|---|
| Deleting activities (including duplicates) | Can't be undone. The duplicate warning is enough; the athlete deletes them. |
| Device wellness fields (weight, HRV, resting HR, sleep, steps etc.) | Devices push these (ownership principle). |
| Activity name, description, streams, intervals, files | Come from the source app or device. |
| Planned workouts beyond the current week | Agreed: the calendar only shows the current week. |
| Anything not created by Claude (`gman-` prefix) | The athlete's own entries are never changed. |

---

## Build order

**Reads**
1. **#2 sport-settings**: small, and fixes the FTP and LTHR lag before the FTP test.
2. **#1 interval-stats**: rebuild `get_activity_window` on it.
3. **#4 z2_efficiency trend**: uses data already fetched.
4. **#5 intervals** and **#7 best efforts**: needed to analyse the FTP test properly.
5. **#3 power-hr-curve** tool and dashboard tile.
6. **#6** segments via interval-stats.
7. **#8 calendar read** and **#9 wellness fields**.

**Writes** (after the reads above, with B0 in place first)

8. **B0 guardrails**: ownership check, undo log, dry run.
9. **#15 threshold settings**: small and immediately useful after the FTP test.
10. **#14 calendar entries for context.**
11. **#16 activity notes, RPE, feel and tags**: straight away, so race debriefs go into Intervals.
12. **#13 weekly plan**: test with one workout first to check device sync, then the full week.
13. **#17 subjective wellness.**

**Later**

14. **#10–12** as needed.

---

# Decisions agreed with the coach (1 Dec 2026)

These override the text above where they differ. The tickets carry the same rules.

1. **Allowlists, enforced in the Worker** (not only in tool descriptions). Any other field is rejected in code.
   - Activity: `icu_rpe`, `feel`, `tags` only. Tags are read, added to and written back, never replaced.
   - Wellness: `soreness`, `fatigue`, `stress`, `mood`, `motivation`, `injury`, `comments` only. Comments are appended, each prefixed `[Claude <date>]`.
   - Device fields (weight, HRV, resting HR, sleep, steps, anything from the activity file) are never written.
2. **Two confirmation tiers.**
   - **Confirm first** (the athlete says yes after a `dry_run`): #15 thresholds, and the first write of each week's plan (#13).
   - **Write, then tell**: everything else, including #14 calendar entries and moving or removing a skipped session. The v2 wording "after confirmation" / "with confirmation" no longer applies.
3. **Activity notes can't be undone.** The API has no delete for activity messages.
   - After writing a note, Claude says it can't be undone, and corrects a mistake with a follow-up note.
   - Debriefs are about training only: tactics, numbers, lessons. No health, family or work details, because anyone who can see the activity may see its comments. Personal context goes in the private wellness comments (#17).
4. **Scales are calibrated from real data.** The athlete sets RPE, feel and each wellness field once by hand. We read the stored values back and record the scale and its direction (is 1 good or bad?) in the code's CONFIRMED table and in the tool description.
5. **Strava-imported activities can't be updated** through the API. Every activity carries `source` and `can_edit_feedback`, so Claude doesn't attempt a write that will fail. Zwift rides arrive directly. The athlete checks whether Garmin outdoor rides arrive via Strava and, if so, connects Garmin to Intervals directly.
6. **Event identity (corrected 2 Dec 2026 after the first live write).** Identity is `external_id` (our key, `gman-<ISO week>-<day>-<slug>` for plan sessions, `gman-<category>-<date>-<slug>` for calendar entries) plus the `g-man` tag. The `uid` is assigned by Intervals: it replaces any uid we send with its own UUID (confirmed live), so it is opaque, never sent and never relied on, and `upsertOnUid` can never match. Our own upsert: look the key up on the day (`external_id`), then PUT by event id if it exists and is ours, refuse if it exists but is not ours, or POST with `upsertOnUid=false` (plan: bulk POST for new sessions, PUT by id for changed ones). Edits, deletes and undo check the `gman-` `external_id` prefix AND the `g-man` tag. The undo log stores the event id after the write, and falls back to the key for older entries. (The original decision, uid with `upsertOnUid=true`, is superseded.)
7. **Per-group write switches.** `WRITE_GROUPS` is a comma list: `thresholds`, `calendar`, `notes`, `plan`, `wellness`. It ships empty, and each group is enabled by its own small PR after a live `dry_run`. `thresholds` is first.
8. **Undo log in a Durable Object, not KV (2 Dec 2026, after the athlete's live test).** KV lagged by up to about a minute, so "No recent write to undo" appeared straight after two writes. The log is now one SQLite-backed Durable Object (`UndoLog`, binding `UNDO_LOG`), strongly consistent, kept 30 days, free-plan compatible. KV is not used for the undo log any more; the old KV entries were already-undone test data and are not migrated.
9. **`no_change` means no write and no log (2 Dec 2026).** If the requested result equals what is stored (only the fields we send are compared; Intervals' own extras are ignored), the tool returns `no_change: true` (plus the older `nothing_to_change` where it existed), sends no request and writes no undo entry, also on a dry run. An identical repeat `add_calendar_event` therefore adds no undo step.

## Release order (replaces "Build order" above)

Changed so the threshold tool can be ready for the FTP test on Thu 3 Dec.

| Release | Tickets | What |
|---|---|---|
| R0 | #44 | Safety net: contract tests, deploy smoke test with rollback |
| R1 | #45 | Settings from sport-settings (ftp, indoor_ftp, LTHR, zones) |
| R2 | #48, #49 | FTP-test analysis: interval detail, best efforts |
| R3 | #54 | Write guardrails (B0) and #15 thresholds; enable `thresholds` |
| R4 | #46, #47 | Activity window and segments via interval-stats |
| R5 | #55, #63 | Calendar entries, activity notes and feedback; enable `calendar,notes` |
| R6 | #50, #51 | Aerobic efficiency |
| R7 | #52, #53 | Calendar read, extra wellness fields |
| R8 | #56 | Weekly plan; enable `plan` |
| R9 | #64 | Subjective wellness; enable `wellness` |

**If #15 isn't live by Thursday,** the athlete updates by hand: Intervals `ftp` and `indoor_ftp` (and LTHR if it changes), plus Zwift, Garmin and Strava.
