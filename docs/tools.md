<!-- GENERATED FILE: do not edit by hand. Run `npm run docs:tools` (in worker/) to regenerate it. -->

# Tool reference

This is exactly what Claude sees: the server instructions and, for every tool, its description and input parameters. It is generated from the code (default timezone, all write groups switched on), so it cannot drift. Output schemas are not listed here; see `worker/test/__snapshots__/tools.json` for the full machine-readable form.

## Glossary (server instructions)

Units: weight in kg, restingHR and avgHR in bpm, hrv in ms, sleepSecs/movingTimeSecs in seconds, distanceMetres and elevationGain in metres, eftp in W (watts), calories in kcal. CTL = fitness (training load weighted over the last 42 days). ATL = fatigue (training load weighted over the last 7 days). Form = CTL - ATL (negative means tired, positive means fresh). rampRate = how fast CTL is rising or falling (CTL points per week). hrZoneTimes = seconds spent in each heart-rate zone, Zone 1 first. trainingLoad = the activity's training load (icu_training_load) that feeds CTL/ATL: power-based when the activity has power, otherwise heart-rate based. hrLoad = heart-rate load only (can differ a lot from trainingLoad on a power ride). avgPower and normalisedPower in W (watts), only on activities with power. source = where the activity came from (e.g. ZWIFT, STRAVA); can_edit_feedback = false for Strava-imported activities, which RPE / feel / tags cannot be written to.

## Read-only tools

### `find_similar_efforts`

**Read-only.**

Find every activity with an interval of a given length and intensity, to compare like-for-like efforts over time (newest first). Defaults: interval type POWER, 15 to 30 minutes (wide because intervals.icu often splits a 20-minute test into slightly shorter pieces) at 90 to 110% of FTP, i.e. roughly 20-minute threshold efforts such as FTP tests and long climbs (The Grade, Spiral Summit). Inputs: min_minutes/max_minutes (1 to 240), min_pct_ftp/max_pct_ftp (40 to 200), optional type (AUTO, POWER, HR, PACE), min_reps/max_reps, limit (default 20, max 50), detail_limit (default 10, max 15). Each row in `efforts` is an activity: id, date, name, type, ftp (the FTP on that day) and `best_interval` = its best matching work interval (label, start_secs, duration_secs, avg_watts, intensity_pct as % of FTP, avg_hr, np): the highest average power in range, or the longest in range if none fits the intensity. `best_interval.source` says where it came from: detected_interval = one of Intervals' own detected work intervals; best_effort = no detected interval was the searched length (typical for a team time trial, which Intervals splits into short pulls), so it is the ride's best stretch of the target length (20 minutes if that is inside the searched range, else the midpoint) from the power data: duration_secs, start_secs, avg_watts, avg_hr, intensity_pct. A best_effort is NOT filtered by % FTP: `outside_intensity_range: true` flags one outside the asked range, so say so when comparing. A ride shorter than the target or without power gets no best_interval. Use it for like-for-like comparison of time, average power, % FTP and average HR across dates. Only the newest detail_limit rows get a best_interval (all rows share one extra request; rows with no detected interval of the searched length cost up to 2 more each); `detail_omitted` says how many rows were left as summary, so call again with a narrower search or use get_activity (include_intervals) on one. `best_interval_unavailable: true` on a row means only that activity's intervals could not be read. When nothing matches, `efforts` is empty with a `note` and a `suggestion` (a concrete wider search): widen the search (e.g. 12 to 35 minutes at 85 to 115% of FTP, or type AUTO) and try again rather than concluding there are no efforts. `probable_duplicate_of` marks a row that probably copies another row (HealthFit etc.); it is only checked among the rows returned, so a copy may go unmarked. `interval_search_unavailable: true` means intervals.icu could not be searched: say so rather than guessing. Read-only, at most 2 + 2 x detail_limit requests (32 at the maximum). Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `min_minutes` | number | no | Shortest interval in minutes (default 15; 1 to 240) |
| `max_minutes` | number | no | Longest interval in minutes (default 30; must not be below min_minutes) |
| `min_pct_ftp` | number | no | Lowest intensity as % of FTP (default 90; 40 to 200) |
| `max_pct_ftp` | number | no | Highest intensity as % of FTP (default 110; must not be below min_pct_ftp) |
| `type` | "AUTO" \| "POWER" \| "HR" \| "PACE" | no | What the intensity is measured in: AUTO, POWER, HR or PACE (default POWER) |
| `min_reps` | integer | no | Only activities with at least this many matching intervals |
| `max_reps` | integer | no | Only activities with at most this many matching intervals |
| `limit` | integer | no | Most activities to return (default 20, max 50) |
| `detail_limit` | integer | no | How many of the newest matches also get their best interval looked up (default 10, max 15); each costs one request |

### `get_activity`

**Read-only.**

One activity in detail: id (or "latest" = newest non-duplicate activity of the last 14 days). detail "summary" (default) or "full" (the raw intervals.icu record). Summary fields: name, type, start_local, moving_time_secs, distance_metres, elevation_metres; avg_power_w, normalised_power_w, intensity_factor_pct (IF as a PERCENTAGE, e.g. 82.5 = 0.825), variability_index, training_load, power_load, hr_load, eftp_w; avg_hr, max_hr, avg_cadence; decoupling_pct, efficiency_factor / power_hr (power:HR), wbal_max_depletion_joules (W' max depletion), joules_above_ftp; power_zone_times ([{zone: 1..7, secs}], indoor rides), sweet_spot_secs and sweet_spot_pct ({min, max} as % of FTP; the sweet spot overlaps the zones, so it is NOT a zone) and hr_zone_times_secs (Zone 1 first); interval_summary (detected intervals, e.g. "2x 7m16s 251w"); ONLY when include_segments is true (it costs up to about 17 requests, so leave it off unless segments matter): segments (only when the activity has segments; up to 20, in ride order: [{name, segment_id, start_secs (from the ride start), duration_secs, distance_metres, avg_watts, normalised_power_w, avg_hr, max_hr, decoupling_pct (only for segments of 10 minutes or more), wbal_start and wbal_end (W' balance in joules at the start and end of the segment: how much of W' a KOM or climb used), max_watts, intensity (% of FTP), average_gradient (%), stats_source}], taken from intervals.icu's own interval-stats (stats_source "interval-stats"; the first 15 segments, one request each), or worked out from the ride's second-by-second data (stats_source "streams (fallback)", without the W' balance, max_watts, intensity and gradient fields); segments_total says how many there were if the list was cut at 20; segment_stats_unavailable is true if neither source could be read for a segment, in which case only name and segment_id are given; segments_unavailable is true if the segment list itself could not be read); ONLY when include_intervals is true (ask for it when analysing an FTP test, a ramp test or any structured / interval session, where interval_summary is too coarse; it adds no extra request for an activity id; "latest" costs one extra call): intervals (work intervals only, in order, up to 40: [{label, type, start_time and end_time (seconds from the ride start), moving_time (secs), average_watts, max_watts, weighted_average_watts (normalised power), intensity (% of FTP), average_heartrate, max_heartrate, average_cadence, decoupling (%), wbal_start and wbal_end (W' balance in joules), zone, training_load, joules_above_ftp}]; missing fields are left out; intervals_total says how many there were if cut at 40) and interval_groups (runs of identical intervals: [{id, count, and the same averages}]); intervals_unavailable is true if the interval data could not be read (the rest of the answer is still fine); ONLY when best_efforts is given as seconds, e.g. [60, 300, 1200] (up to 5; one or two extra calls per duration, so leave it off otherwise): best_efforts = [{secs, watts (best average power for that duration WITHIN this ride), start_secs (from the ride start), start_local, avg_hr, max_hr, decoupling (%, only for 10 minutes or longer)}], in ascending duration; an entry may instead be {secs, too_short: true} (ride shorter than that), {secs, unavailable: true} (that search failed) or carry hr_unavailable: true (power found, HR could not be read); best_efforts_unavailable is true if the best efforts could not be read at all (the rest of the answer is still fine). FOR AN FTP TEST OR A RACE: ask best_efforts [1200] and use 95% of the 20-minute power as a guide to FTP; compare it with Intervals' own eFTP (eftp_w) and say which you trust and why. source (ZWIFT, Garmin, HealthFit...), is_duplicate and duplicate_of (probable duplicate, e.g. a HealthFit copy); is_race (the name contains "Race:" or "Zwift Racing League"); rpe (1 = very easy to 10 = maximal), feel (stored 1 = strong, 2 = good, 3 = normal, 4 = poor, 5 = weak; LOW is GOOD) with feel_word giving the word, and notes, when logged; can_edit_feedback (false for Strava-imported activities, which the API cannot update: do not try set_activity_feedback on those). Missing fields are left out. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | yes | intervals.icu activity id (e.g. "i12345678"), or "latest" for the newest non-duplicate activity in the last 14 days |
| `detail` | "summary" \| "full" | no | "summary" (default) = key numbers; "full" = the raw intervals.icu record |
| `include_intervals` | boolean | no | true = also return the full detail of each work interval and the interval groups (summary only; default false). Use for FTP tests and structured sessions |
| `include_segments` | boolean | no | true = also return the activity's segments (Zwift/Strava segments such as KOMs and climbs) with their numbers (summary only; default false). Costs one request plus up to 16 more, so ask for it only when segments matter |
| `best_efforts` | number[] | no | Durations in seconds (up to 5, e.g. [60, 300, 1200]) = also return the best average power within this ride for each, with when it started and the HR and decoupling for that stretch (summary only; default off) |

### `get_activity_window`

**Read-only.**

Stats for PART of one ride, picked by id. start and end are seconds from the start of the ride (unit "seconds", the default) or metres from the start (unit "metres"); end is optional and defaults to the end of the ride. Returns duration, average and normalised power (30 s rolling average, 4th power), average and max HR, power_hr (average power / average HR) and decoupling_pct for that window only. Decoupling compares Power:HR of the first half of the window with the second half: (first - second) / first x 100. Positive = drift (HR rose for the same power, i.e. fatigue or heat); about 0 or negative = steady. Use it to (1) read decoupling WITHOUT a post-race cooldown or warm-up: set end (or start) to clip it out, and (2) split out a climb or a hard section for a race debrief, by seconds or by a distance range. The numbers come from intervals.icu's own interval-stats (`source: "interval-stats"`), which also adds max_watts, average_watts_kg, intensity (% of FTP), training_load, joules, joules_above_ftp, min_heartrate, wbal_start / wbal_end (W' balance in joules at the start and end: use them to see how much of W' a climb or an effort used), average_cadence, zone, average_gradient and total_elevation_gain. If interval-stats cannot be read the numbers are worked out from the ride's second-by-second data instead (`source: "streams (fallback)"`) and those extra fields are missing. Power fields are left out if the ride has no power; a window in metres needs a distance stream. Errors: window outside the ride, end not after start, or shorter than 60 s. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | yes | Activity id (get_activity with "latest" or list_activities gives it) |
| `start` | number | no | Window start: seconds from the start of the ride, or metres if unit is "metres" (default 0) |
| `end` | number | no | Window end, same unit as start (default: the end of the ride) |
| `unit` | "seconds" \| "metres" | no | What start and end mean (default seconds) |

### `get_aerobic_efficiency`

**Read-only.**

Is the athlete's aerobic fitness improving? Compares HEART RATE at the same POWER over the last window_days days (default 28, max 180, Europe/London dates) with the window_days days before that, for the power buckets 150, 175, 200, 225 W. A LOWER heart rate at the same power means fitter. Each bucket has `current` and `previous` ({bpm, minutes of data behind it}); a bucket with under 10 minutes in a window is ignored (that side is left out, so there is no change). When both sides exist: change_bpm (current minus previous; negative = heart rate fell = better) and direction: down (better), up (worse) or flat (within 2 bpm, our own band, not a coach-agreed one: treat flat as noise). Quote the minutes so the athlete can judge how solid each figure is. Indoor rides only (Zwift: asked as sport type VirtualRide; only rides with a power stream can contribute). Use it for 'is my Z2 getting easier?' questions; get_trends z2_efficiency gives the per-ride view. `aerobic_efficiency_unavailable: true` means intervals.icu could not be read (no buckets): say so rather than guessing. Two requests. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `window_days` | integer | no | Length of each window in days (default 28, max 180). The last N days are compared with the N days before them |

### `get_calendar`

**Read-only.**

The athlete's intervals.icu calendar context: races (RACE_A = main goal, RACE_B, RACE_C), illness (SICK), injury (INJURED), holidays (HOLIDAY) and notes (NOTE), from days_back days ago (default 14) to days_ahead days ahead (default 28), Europe/London dates. Use it before planning or judging load: a holiday, illness or injury explains a gap or a low week, and a race sets the target date (get_snapshot also gives next_race and days_to_next_race). Each event has id, uid (intervals.icu's own opaque id, never relied on), external_id and its copy `key`, start_date_local, end_date_local (EXCLUSIVE: the entry ends at the start of that day, so 2026-09-20T00:00:00 means it covers up to and including 19 Sep; intervals.icu also adds it to single-day entries as start + 1 day), last_day (the last day the entry covers, YYYY-MM-DD = end_date_local minus 1 day; present whenever end_date_local is: tell the athlete this date, never end_date_local), category, name, description, type, tags and gman_owned (true for entries created by this connector: key / external_id starting `gman-` AND tag `g-man`; everything else is the athlete's own and must not be changed). Planned workouts and training-plan entries are never included. `events: []` means nothing is on the calendar for those dates; `calendar_unavailable: true` means it could not be read (say so, do not assume it is empty). Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `days_back` | integer | no | Days before today to include (default 14, max 365) |
| `days_ahead` | integer | no | Days after today to include (default 28, max 366) |

### `get_hr_curve`

**Read-only.**

Best SUSTAINED HEART RATE (bpm) for each window in days (default 42 and 90, each ending today) at each duration (default 5, 20 and 60 min), with the local date and activity id of each best, for sport type VirtualRide (default), Ride or Run. Use it to check a threshold-HR (LTHR) change intervals.icu made automatically (e.g. 161 to 163) against history: compare it with the best 20-minute HR. ROUGH GUIDE ONLY, not a rule: best 20-minute HR x about 0.95 is near LTHR (a hard solo effort is needed for it to mean anything). A duration with no data is left out of bests. `hr_curve_unavailable: true` means intervals.icu could not be read: say so rather than guessing. Read-only, one request. For power use get_power_curve. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `windows` | integer[] | no | Windows in days, each ending today (default 42, 90; max 365 days) |
| `durations` | integer[] | no | Effort lengths in seconds (default 300, 1200, 3600 = 5, 20, 60 min) |
| `type` | "VirtualRide" \| "Ride" \| "Run" | no | Sport type (default VirtualRide; also Ride or Run) |

### `get_power_curve`

**Read-only.**

Best power (watts) for each window in days (default 42 and 90, each ending today, Europe/London dates) at each duration (default 5 s, 1, 3, 5, 10, 20 and 60 min), with the local date and activity id where each best was set. Use get_activity with that id for detail. INDOOR ONLY by rule: only non-duplicate rides with real power count (a watts stream or device_watts true), because the athlete has no outdoor power meter; type and trainer are never used. A duration with no data is left out of bests. `source` says which data path was used; excluded_efforts counts bests set by a duplicate or a ride without power. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `windows` | integer[] | no | Windows in days, each ending today (default 42, 90; max 365 days) |
| `durations` | integer[] | no | Effort lengths in seconds (default 5, 60, 180, 300, 600, 1200, 3600 = 5 s, 1, 3, 5, 10, 20, 60 min) |

### `get_run_pace`

**Read-only.**

RUNNING pace, read-only. Use it for running and parkrun (5 km) progress and for race-pace guidance from threshold pace. Returns: (1) the best time and pace (min/km, m:ss) for 1 km, 5 km and 10 km in each window in days (default 42 and 365, each ending today), with the date and activity id; a distance with no data is left out; (2) efforts_5k: the best 5 km inside each run, newest first, up to 10, over the last days_for_5k days (default 365, max 730); (3) threshold_pace from the Run sport settings, as min/km (pace_units is the unit intervals.icu displays). The athlete only runs occasionally, so empty results are normal: a window with no runs has no bests and note 'no runs in this window'; empty efforts_5k has efforts_5k_note. Say so plainly, do not invent times. pace_curve_unavailable / efforts_5k_unavailable / threshold_pace_unavailable mean that part could not be read: say so rather than guessing, the other parts still stand. Race pace guidance is a rough guide from threshold pace and recent bests, not a rule. Read-only. For cycling use get_power_curve. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `windows` | integer[] | no | Windows in days, each ending today (default 42, 365; max 730 days) |
| `days_for_5k` | integer | no | How many days back to look for best 5 km efforts (default 365, max 730) |

### `get_snapshot`

**Read-only.**

Today's fitness (CTL, ATL, rampRate), wellness (weight, resting HR, HRV, steps, sleep). Sleep, HRV and resting HR stored on a date belong to the night BEFORE that date, so `wellness` holds TODAY's record only: if the athlete did not wear the watch, those values are missing and must NOT be reported as last night. Weight falls back to the most recent in 14 days (wellness_dates.weight says which day). `wellness.steps` is steps SO FAR today (not a daily total) with `steps_as_of` (when it was updated); `wellness.steps_yesterday` is yesterday's full total with its date; `wellness.steps_display` is "yesterday" before 12:00 Europe/London and "today" from 12:00, so quote the figure it names (and say which it is). `wellness_last_known` gives the latest hrv / restingHR / sleepSecs / steps with their dates, as context only (never as last night, never feeding the flags). It also gives the last 14 days of activities, from intervals.icu, plus last_activity_sync / last_wellness_sync (data freshness; sync_source says whether each is a real sync time or a proxy). Every tool response has as_of (local time). Probable duplicate activities (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out of recentActivities and listed in possible_duplicates with the load each adds; duplicate_load_7d is their total load over the last 7 days. LIMITATION: CTL, ATL and form come from intervals.icu and STILL INCLUDE duplicate load, so fatigue can look inflated by about duplicate_load_7d. The fix is to delete the duplicate in intervals.icu; nothing is deleted automatically. `settings` = the athlete's intervals.icu sport settings per sport (VirtualRide, Ride, Run): `ftp`, `indoor_ftp`, lthr, max_hr, HR zones (bpm), power zones (% of FTP and watts), zone names, w_prime, p_max, sweet spot, threshold_pace (Run), `updated` (when the settings were last edited), plus resting HR and current weight. IMPORTANT: `ftp` is the OUTDOOR FTP and `indoor_ftp` is the INDOOR FTP. Indoor rides (Zwift / VirtualRide / trainer) are judged against `indoor_ftp`; outdoor Rides against `ftp`. They can legitimately differ (e.g. 263 outdoor vs 257 indoor), so always say which one you mean and never mix them; if `indoor_ftp` is missing, no separate indoor FTP is set and `ftp` applies to both. Power zone watts are from `ftp`; `from_watts_indoor` / `to_watts_indoor` are from `indoor_ftp` when set. `settings.source` is 'sport-settings' normally. If it is 'activities (fallback)' (sport_settings_unavailable true) the values came from the latest activity of each sport in the last 14 days instead, have no indoor_ftp, and may lag a change made today; say so. A sport in settings.missing_sports has no settings. `readiness` is the green/amber/red answer to 'does a test or hard session go ahead today?': USE IT whenever deciding that. It compares today's (last night's) HRV and resting HR with 60-day baselines (hrv normal range = mean +/- 1 SD) and raises flags: hrv_low, rhr_up (5+ bpm above baseline two days running), short_sleep (under 6 h last night), form_high_risk (form zone is high_risk: form below -30 as a PERCENTAGE OF CTL by default, i.e. (CTL - ATL) / CTL below -30%; or below -30 points if the worker is set to absolute mode). readiness.form has value (CTL - ATL), percent, zone (transition >+20, fresh +5..+20, grey -10..+5, optimal -30..-10, high_risk <-30) mode (percent or absolute) and bands (every zone as {zone, from, to}, highest first, in the units of mode). readiness.thresholds gives the numbers behind the flags and the overnight cut-off; readiness.flags_total is 4; `timezone` is the athlete's. hrv.recorded_today / restingHR.recorded_today / sleep.recorded_last_night say whether last night was recorded; hrv.last_known, restingHR.last_known and sleep.last_known give older readings with dates, as context only. Red = 2+ flags or form_high_risk; amber = 1 flag; green = none. A flag that is missing from the output is UNKNOWN (no data, e.g. watch not worn), not false; unknown_flags counts them, so say when the status rests on incomplete data. Overnight metrics (sleep, HRV, resting HR) are stored on the wake-up date and usually sync by about 10am local time: hrv.status / restingHR.status / sleep.status is recorded, pending (missing before 10:00 local: probably not synced yet, say 'pending' and suggest checking later, do NOT call it a missed night) or not_recorded (missing from 10:00 on). pending_flags counts flags unknown only because of pending values; unknown_flags excludes them. Pending and unknown flags never count towards the status, so a GREEN with pending flags can still change once they sync. `next_race` ({name, date, category, days_until}) and `days_to_next_race` give the next race on the intervals.icu calendar (RACE_A/B/C, today counts, within a year); both are left out when none is booked, and `calendar_unavailable: true` means the calendar could not be read (then say you don't know, not that there is no race). Use get_calendar for illness, injury, holidays and notes. `wellness` also carries, ONLY when today's record has them: avgSleepingHR, sleepScore, sleepQuality, hrvSDNN, respiration, spO2, readiness (the device's own score), soreness, fatigue, stress, mood, motivation, injury, comments and vo2max. Missing means not recorded, never zero. Scales and direction (is a high soreness bad?) are not confirmed yet, so quote the numbers without interpreting them. `wellness_fields_available` reports, for each of those fields, on how many of the last 30 days it has data (`days_with_data`, out of `days_with_record`). It is information only and does not change `readiness`. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

_No parameters._

### `get_trends`

**Read-only.**

Direction of travel over the last N days (default 90, max 365) for the chosen metrics (default: all). Metrics: weight (kg), hrv (ms), restingHR (bpm), sleepSecs (seconds), eftp (W, estimated FTP), ctl (fitness), atl (fatigue), ramp (rampRate: CTL points per week), steps (per day), z2_efficiency (aerobic efficiency, W per bpm), form (CTL - ATL in points, so negative = tired, positive = fresh), form_pct ((CTL - ATL) / CTL * 100; form as a percentage of fitness). form and form_pct also carry zone for the latest day (transition, fresh, grey, optimal, high_risk), read as percent of CTL or points per the worker's FORM_BAND_MODE (default percent). weight, hrv, restingHR, sleepSecs and steps are noisy, so they also include rolling7 (a 7-day rolling average; needs at least 4 days of data) next to the raw daily series. ctl and atl are already smoothed by intervals.icu (42-day and 7-day weighting), so they are raw daily values with no extra smoothing. eftp is a step series: it only changes occasionally, so days without a new value repeat the last known one. eftp comes from the activities' icu_rolling_ftp (latest non-duplicate Ride or VirtualRide of each day); `source` says so, or flags the wellness sportInfo fallback. z2_efficiency is each indoor ride's Z2 power:HR (icu_power_hr_z2, watts per heart-beat: HIGHER = fitter aerobically). Only non-duplicate rides with real power (a watts stream; type and trainer are never used) and at least 20 minutes in Z2 count, so a short ride is left out (a day with two qualifying rides is averaged). It has no rolling7: avg7 is the mean of the qualifying rides in the last 7 days (null if none), and change7d / change28d use the same available-days method as the noisy metrics (change28d_basis and low_data apply, and with few rides low_data will often be true). direction up = more efficient; flat band is 0.03 W/bpm. A day with no data has no value (never 0). Per metric: current (latest value), avg7 (latest 7-day average), change7d and change28d (current vs 7 / 28 days earlier; ctl, atl, form, form_pct, ramp and eftp compare the exact days), and direction: up, down or flat, based on change28d. flat means the change is inside a small per-metric threshold (weight 0.5 kg, hrv 3 ms, restingHR 2 bpm, sleepSecs 20 minutes, eftp 2%, ctl 3, atl 5, form 5 points, form_pct 5 percentage points, ramp 1 CTL point/week, steps 1,000/day on the 7-day average, z2_efficiency 0.03 W/bpm), so it is not a real trend. For the noisy metrics (weight, hrv, restingHR, sleepSecs, steps, and z2_efficiency) change7d and change28d are the difference between averages of the available days around each point, not single days: now = mean of the days with data in the last 7 days (last 14 if none); then = mean of the days with data in a 7-day window centred 28 days ago (widened to +-7 days, then up to 42 days back if empty; for change7d a window of 4 to 6 days just before the last 7 days). change28d_basis gives the dates and the number of values behind each side (now_from, now_to, now_n, then_from, then_to, then_n); low_data: true means either side has fewer than 3 values, so say the change is only indicative. If either side has no data within those limits, the change and direction are omitted. avg7 and rolling7 are unchanged (need 4 of 7 days). steps EXCLUDES TODAY from rolling7, avg7, change7d and change28d, because today's count is still partial; today's raw value stays in `series` (and `current`). direction is omitted when there is not enough data. Empty fields are left out of all tool output. Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `days` | integer | no | How many days back to look (default 90, max 365) |
| `metrics` | "weight" \| "hrv" \| "restingHR" \| "sleepSecs" \| "eftp" \| "ctl" \| "atl" \| "form" \| "form_pct" \| "ramp" \| "steps" \| "z2_efficiency"[] | no | Which metrics to return (default: all) |

### `get_weekly_summary`

**Read-only.**

Consistency per ISO week (Monday to Sunday, Europe/London) for the last N weeks (default 8, max 26), oldest first; the current week is included with in_progress true. Optional target = sessions per week that count as a hit (default 5). SESSION COUNT RULES (report them this way): a session is a ride (Ride, VirtualRide, GravelRide etc.), a run (Run, VirtualRun, TrailRun; parkrun is a run) or a strength session (type WeightTraining) of 15 minutes or more. Walks and hikes do NOT count, a strength session under 15 minutes does NOT count, and flagged duplicates (e.g. HealthFit copies) are left out of everything. counts_by_type lists every non-duplicate activity by type, including the ones that do not count. Per week: week_start, sessions, total_load (all non-duplicate activities, walks included), target, hit (sessions >= target), by_sport {ride, run, strength} each with hours, distance_km and load (icu_training_load; counted sessions only), strength_sessions, and time_in_zone: power_secs (seconds in power zones 1.., indoor rides) and hr_secs (seconds in HR zones 1.., outdoor rides and runs). Indoor or outdoor is decided from the recording's streams only: a ride with a power (watts) stream is indoor, because the athlete has no outdoor power meter (Zwift rides also carry a virtual latlng stream, so GPS can't be used); the type name and trainer flag are never used. Empty weeks are present with zeros. current_streak = completed weeks in a row (most recent first) that hit the target; the in-progress week adds 1 only once it has hit, and a week still short of target does not break the streak. this_week = {sessions, target, remaining}. The streak can only look back as far as the weeks requested, so ask for more weeks for a long streak. PLANNED VS DONE (current week only): `planned` lists the sessions this connector wrote to the calendar with write_week_plan (external_id gman-<ISO week>-<day>-<slug>, tag g-man): per session key (that external_id; pass it to update_planned_session / remove_planned_session), uid (intervals.icu's own opaque id, ignore it), date, day, kind (anchor = WORKOUT, bonus = NOTE), name, type, done and matched_activity, plus anchors_planned, anchors_done, bonus_planned, bonus_done (also top-level anchors_planned and anchors_done). done is true when an activity happened the SAME DAY in the SAME SPORT FAMILY (any ride type for Ride or VirtualRide, Run, WeightTraining of 15+ minutes); it does not judge whether the workout was followed. done left out = cannot tell (no sport on the planned session, e.g. a bonus note). planned is empty when nothing is planned; planned_unavailable true means the calendar could not be read (the rest is unaffected). Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `weeks` | integer | no | How many ISO weeks (Monday to Sunday), the current one included (default 8, max 26) |
| `target` | number | no | Sessions per week to count as a hit (default 5) |

### `list_activities`

**Read-only.**

List activities for the last N days (default 14, max 90), newest first. Probable duplicates (e.g. a HealthFit copy of a Zwift or Garmin ride) are left out unless include_duplicates is true. Optional `type` keeps only that intervals.icu activity type (exact name, case-insensitive, e.g. "Ride", "VirtualRide", "Run"; a list of types also works). Units and terms (CTL, ATL, Form, rampRate, hrZoneTimes and the field units) are defined once in this server's instructions.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `days` | integer | no | How many days back to look (default 14, max 90) |
| `type` | string \| string[] | no | Only this activity type, exactly as intervals.icu names it, case-insensitive, e.g. "Ride", "VirtualRide", "Run"; or a list of types |
| `include_duplicates` | boolean | no | true = also list probable duplicates (default false: they are left out) |

## Write tools

### `add_activity_note`

**Write** (group `notes`; tier `tell`).

POSTS one comment (note) on one of the athlete's activities in intervals.icu, e.g. a short debrief after a race or key session. TIER: tell. Call it ONCE with dry_run: false when the athlete has asked for a note or agreed the wording, then TELL them what you wrote. dry_run defaults to TRUE (shows the note and writes nothing). A NOTE CANNOT BE UNDONE: intervals.icu has no way to delete an activity comment, and undo_last_write cannot remove it. After writing one, ALWAYS tell the athlete it can't be undone; if it has a mistake, correct it with a follow-up note. Never post the same note twice. TRAINING CONTENT ONLY: tactics, numbers, lessons. NO health, family or work details, because anyone who can see the activity may see its comments. Anything personal belongs in the private wellness comments, not here. Needs the activity id (from get_activity or list_activities), not "latest".

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `activity_id` | string | yes | The activity id (from get_activity or list_activities, e.g. "i12345678"), never "latest" |
| `text` | string | yes | The note: training content only (tactics, numbers, lessons), up to 2000 characters |
| `dry_run` | boolean | no | Default TRUE: only show what would be written, write nothing. Pass false to really write |

### `add_calendar_event`

**Write** (group `calendar`; tier `tell`).

ADDS one entry to the athlete's intervals.icu calendar: SICK, INJURED, HOLIDAY, NOTE, or a race (RACE_A, RACE_B, RACE_C), with a start_date, an optional end_date (YYYY-MM-DD) and a name. end_date is the athlete's LAST day, INCLUSIVE ("18 to 20 Sep" = start_date 2026-09-18, end_date 2026-09-20); the tool converts it, because intervals.icu's own end_date_local is exclusive (get_calendar shows last_day for the real last day). RACES NEED A SPORT TYPE: pass `type` (Ride, VirtualRide, GravelRide, MountainBikeRide, Run, VirtualRun or TrailRun), e.g. Zwift Racing League -> VirtualRide, an Audax or sportive -> Ride; without it intervals.icu rejected races (422), so the tool refuses a race with no type before sending anything. type is optional for SICK, INJURED, HOLIDAY and NOTE. Nothing else is accepted: never WORKOUT or PLAN, and this tool cannot edit or delete anything. TIER: tell. Use it when the athlete tells you about an illness, injury, holiday or race, or asks you to note something on the calendar. dry_run defaults to TRUE (shows the entry and writes nothing): when the athlete's intent is clear, call it once with dry_run: false and then TELL them in ONE line what you added and that it can be undone, e.g. "Added SICK 2 to 6 Nov (can be undone)." Check get_calendar first so you do not add something that is already there. The entry is stamped as ours (external_id starting gman-, shown as `key` in get_calendar, plus the tag g-man; intervals.icu assigns its own uid, which is never used), so asking for the same entry twice finds the first one and updates it instead of duplicating it. If the stored entry already matches what you asked for, nothing is sent or logged and the result says no_change: true (tell the athlete it was already on the calendar; there is nothing to undo). The result gives event_id and key. If intervals.icu refuses, the error carries its own explanation (e.g. status 422: <reason>); pass that on to the athlete. Undo with undo_last_write (it finds the entry by the event id it logged, or by its key, and removes it, or restores the previous version if this updated an existing one). get_calendar shows the new entry straight away.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `category` | "RACE_A" \| "RACE_B" \| "RACE_C" \| "SICK" \| "INJURED" \| "HOLIDAY" \| "NOTE" | yes | SICK, INJURED, HOLIDAY, NOTE, or RACE_A / RACE_B / RACE_C. Nothing else is accepted (never WORKOUT or PLAN) |
| `start_date` | string | yes | First day, YYYY-MM-DD (the athlete's local date) |
| `end_date` | string | no | The LAST day, INCLUSIVE, YYYY-MM-DD, for entries that span days (illness, holiday): "18 to 20 Sep" is start_date 2026-09-18, end_date 2026-09-20. The tool converts it for intervals.icu, whose own end_date_local is exclusive. Omit for a single day |
| `type` | "Ride" \| "VirtualRide" \| "GravelRide" \| "MountainBikeRide" \| "Run" \| "VirtualRun" \| "TrailRun" | no | Sport type. REQUIRED for races (RACE_A/B/C): Zwift Racing League -> VirtualRide, an Audax or sportive -> Ride, a gravel race -> GravelRide, a running race -> Run. Optional for SICK, INJURED, HOLIDAY and NOTE |
| `name` | string | yes | Short title, e.g. "Flu" or "Club TT" (max 100 characters) |
| `description` | string | no | Optional longer text (max 1000 characters) |
| `dry_run` | boolean | no | Default TRUE: only show what would be added, write nothing. Pass false to really write |

### `remove_planned_session`

**Write** (group `plan`; tier `tell`).

REMOVES ONE planned session of the current week that this connector wrote (its key starts gman- and it has the g-man tag; pass it as `key`, the `gman-...` text shown as `key` / `external_id`), for example one the athlete says they are skipping. Never removes anything else, and there is no way to remove a range. TIER: tell. Call once with dry_run: false when the athlete has said the session is off, then TELL them in ONE line what you removed and that it can be undone. dry_run defaults to TRUE (shows what would be removed and writes nothing). Undo with undo_last_write (it puts the session back).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | string | yes | The planned session's key (the `gman-...` text shown as `key` / `external_id`, not the uid; current week) |
| `dry_run` | boolean | no | Default TRUE: only show what would be removed, write nothing. Pass false to really remove |

### `set_activity_feedback`

**Write** (group `notes`; tier `tell`).

SETS the athlete's own feedback on one activity: rpe (rate of perceived exertion, whole number 1 = very easy to 10 = maximal), feel (one WORD: strong, good, normal, poor or weak, exactly as Intervals.icu shows it) and/or add_tags (tags to ADD). Scales confirmed against the athlete's own entry (2 Dec 2026): feel is stored as 1 = strong ... 5 = weak, so a LOW stored number is GOOD; always pass the word, never a number. Use the athlete's own words about how it felt; do not guess a feel they did not give. TIER: tell. Only write what the athlete has told you. dry_run defaults to TRUE (shows the change and writes nothing); call with dry_run: false, then TELL the athlete in one line what you set and that it can be undone. Tags are read, the new ones added and the merged list written back: existing tags are never removed or replaced. Only icu_rpe, feel and tags can be written, nothing else. The result gives the previous RPE, feel and tags. Undo with undo_last_write: it restores RPE and feel and removes only the tags this write added. NOT POSSIBLE on Strava-imported activities (the API refuses them): check can_edit_feedback in get_activity / list_activities first; if it is false do not try, and say so. If intervals.icu still refuses, report it and do not retry.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `activity_id` | string | yes | The activity id (from get_activity or list_activities, e.g. "i12345678"), never "latest" |
| `rpe` | integer | no | Rate of perceived exertion, a whole number 1 (very easy) to 10 (maximal) |
| `feel` | "strong" \| "good" \| "normal" \| "poor" \| "weak" | no | How the athlete felt, as the word Intervals.icu shows: strong, good, normal, poor or weak (converted to the stored number for you) |
| `add_tags` | string[] | no | Tags to ADD to the activity (existing tags are kept; nothing is ever removed) |
| `dry_run` | boolean | no | Default TRUE: only show what would be written, write nothing. Pass false to really write |

### `set_wellness_notes`

**Write** (group `wellness`; tier `tell`).

LOGS how the athlete says they feel on one day in their PRIVATE intervals.icu wellness record: soreness, fatigue, stress, mood, motivation, injury (each as a WORD) and/or a comment, for `date` (today or up to 7 days back, never the future). Only these seven fields can be written. Device data (weight, resting HR, HRV, sleep, steps, SpO2 and so on) belongs to the athlete's devices and is refused. WORDS, not numbers, exactly as the Intervals.icu wellness screen shows them (best first): soreness, fatigue and stress take low / avg / high / extreme; mood takes great / good / ok / grumpy; motivation takes extreme / high / avg / low; injury takes none / niggle / poor / injured. Use the athlete's own wording to pick the nearest word. The words are stored as 1 to 4 and 1 is ALWAYS the best option (calibrated 2 Dec 2026), so a LOW stored number is GOOD, including motivation (1 = extreme motivation). Talk in the words, not the numbers. TIER: tell. Only write what the athlete has told you. dry_run defaults to TRUE (shows the change and writes nothing; it also returns raw_today, today's raw stored numbers, for calibration). Call with dry_run: false, then TELL the athlete in ONE line what you logged and that it can be undone, using `summary`, e.g. "Logged soreness: avg, comment added (can be undone)." COMMENTS ARE PRIVATE, so this is where personal context belongs (illness, family, work stress, sleep worries), NOT in activity notes, which other people may see. A comment is APPENDED as a new line prefixed [Claude <d Mon>] (e.g. [Claude 2 Dec]); existing comments are never replaced. Keep it short and factual. The result gives previous and new values (with words). Undo with undo_last_write: it restores the previous values and the exact previous comment text, and refuses if the day was changed again since.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `date` | string | yes | The day the feeling belongs to, YYYY-MM-DD (Europe/London): today or up to 7 days back, never a future date |
| `soreness` | "low" \| "avg" \| "high" \| "extreme" | no | Muscle soreness: one of low, avg, high, extreme (best first; stored as 1 to 4, 1 = best) |
| `fatigue` | "low" \| "avg" \| "high" \| "extreme" | no | Tiredness: one of low, avg, high, extreme (best first; stored as 1 to 4, 1 = best) |
| `stress` | "low" \| "avg" \| "high" \| "extreme" | no | Stress: one of low, avg, high, extreme (best first; stored as 1 to 4, 1 = best) |
| `mood` | "great" \| "good" \| "ok" \| "grumpy" | no | Mood: one of great, good, ok, grumpy (best first; stored as 1 to 4, 1 = best) |
| `motivation` | "extreme" \| "high" \| "avg" \| "low" | no | Motivation to train: one of extreme, high, avg, low (best first; stored as 1 to 4, 1 = best) |
| `injury` | "none" \| "niggle" \| "poor" \| "injured" | no | Injury niggles: one of none, niggle, poor, injured (best first; stored as 1 to 4, 1 = best) |
| `comments` | string | no | A short note for the private wellness comments (up to 1000 characters). It is APPENDED as a new line prefixed [Claude <d Mon>]; existing text is never replaced |
| `include_raw` | boolean | no | Also return today's raw stored subjective numbers (raw_today), for calibration. Default true on a dry run, false on a real write |
| `dry_run` | boolean | no | Default TRUE: only show what would be written, write nothing. Pass false to really write |

### `undo_last_write`

**Write** (group `thresholds` or `calendar` or `notes` or `plan` or `wellness`; tier `confirm`).

Reverses the most recent undoable write made by the write tools (within 30 days), restoring the previous values. Writes that cannot be undone (activity notes) are skipped and listed in skipped_non_undoable; tell the athlete which. TIER: confirm. Call with dry_run: true first (the default), show the athlete what would be restored, and call with dry_run: false only after they agree. Refuses if the same settings were changed again since.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `dry_run` | boolean | no | Default TRUE: only show what would be restored. Pass false only after the athlete has agreed. |

### `update_planned_session`

**Write** (group `plan`; tier `tell`).

CHANGES ONE planned session of the current week that this connector wrote (its key starts gman- and it has the g-man tag): move it to another day of this week, rename it, or change its description, steps (replaces the session's steps; same data shape as in write_week_plan, never text syntax), type, duration_minutes or indoor flag. Changing only the description keeps the steps. Steps are how a session reaches Zwift or Garmin; a WORKOUT without steps is calendar-only (tell the athlete). The result gives `structured` after a real write (false means it will not reach the devices: tell the athlete). Anything else on the calendar (the athlete's own entries, Zwift-synced events) is refused, and so is a date outside the current week. TIER: tell. When the athlete asks to move or change a session (for example they are skipping a day), call once with dry_run: false and then TELL them in ONE line what changed and that it can be undone, e.g. "Moved Thursday's FTP test to Friday (can be undone)." dry_run defaults to TRUE (shows the change and writes nothing). Pass `key`: the `gman-...` text shown as `key` / `external_id` in get_weekly_summary (planned.sessions) or get_calendar (not the uid). A move changes the day in the key (the result gives new_key). Undo with undo_last_write.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | string | yes | The planned session's key, e.g. gman-2026W49-thu-ftp-test: the `gman-...` text shown as `key` (also `external_id`) in get_weekly_summary planned.sessions or get_calendar. Not the uid. Must start gman- |
| `changes` | object | yes | Only the fields to change |
| `dry_run` | boolean | no | Default TRUE: only show the change, write nothing. Pass false to really write |

### `update_threshold_settings`

**Write** (group `thresholds`; tier `confirm`).

CHANGES the athlete's intervals.icu threshold settings after a test: ftp (outdoor), indoor_ftp, lthr and max_hr for ONE sport (Ride, VirtualRide or Run). TIER: confirm. ALWAYS call with dry_run: true first (that is the default), show the athlete the before and after values from `summary`, and call with dry_run: false ONLY after the athlete has explicitly agreed. Never skip the dry run. Changes of more than ±15% from the current value are refused as a likely typo, and there is no override. Heart-rate zones are recalculated only when lthr or max_hr changes. Only these four fields can be written; nothing else in the settings is touched. The result has before, after, sent, summary, and unexpected_changes (any other setting that moved: tell the athlete if this is not empty). It can be undone with undo_last_write. After a real write, remind the athlete that Zwift, Garmin and Strava FTP must be updated by hand: this tool only changes intervals.icu.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sport` | "Ride" \| "VirtualRide" \| "Run" | yes | Which sport's settings: Ride (outdoor), VirtualRide (Zwift) or Run |
| `ftp` | integer | no | New (outdoor / default) FTP in watts |
| `indoor_ftp` | integer | no | New indoor (Zwift / VirtualRide) FTP in watts |
| `lthr` | integer | no | New lactate threshold heart rate in bpm |
| `max_hr` | integer | no | New max heart rate in bpm |
| `dry_run` | boolean | no | Default TRUE: only show what would change, write nothing. Pass false only after the athlete has agreed. |

### `write_week_plan`

**Write** (group `plan`; tier `confirm`).

WRITES the athlete's training plan for the CURRENT week (Monday to Sunday, Europe/London) onto their intervals.icu calendar in one call. Any date outside the current week is refused, and no other week can be planned. Each session has a date, a kind, a name, and for anchors a type (Ride, VirtualRide, Run or WeightTraining) with optional duration_minutes and indoor, plus an optional plain-text description (NOT Intervals workout syntax: a line starting with - or like 3x is refused). STEPS: for ANY session meant to reach Zwift or Garmin, give `steps` (anchors only) as DATA, never as text syntax: a list of {minutes, pct_ftp, pct_ftp_to? (ramp), cadence?, label?} and repeats {repeat, steps:[...]}. The Worker writes the Intervals workout text and sets the session length from the steps (do not also give duration_minutes unless it matches). Limits: minutes 1-240 (whole or .5), pct_ftp 40-150, cadence 50-130, label plain words max 40, repeat 2-20 with 1-10 steps and no nesting, at most 20 items and 360 minutes. Example: {date, kind: "anchor", name: "Z2 endurance", type: "VirtualRide", steps: [{minutes:10,pct_ftp:55,label:"Warmup"},{minutes:30,pct_ftp:65},{minutes:5,pct_ftp:50,label:"Cooldown"}]}. A WORKOUT WITHOUT steps is calendar-only: it will NOT appear on Zwift or Garmin (the result lists it in calendar_only), so tell the athlete. A bonus (NOTE) cannot have steps. After a real write the result gives `structured` (true if intervals.icu turned the steps into a structured workout); if it is false, or the summary warns, tell the athlete that session will not reach their devices. kind anchor = a session that must happen (written as a WORKOUT, which syncs to devices); kind bonus = optional (written as a NOTE, which does not). TIER: confirm. The FIRST write of each week's plan: call with dry_run: true (the default), show the athlete the sessions from `will_create` and `summary`, and call with dry_run: false ONLY after they say yes. Never skip the dry run. If the week already has sessions from this connector the result says is_update: true and lists will_update with the exact changes: treat it as an update, show those changes and get a yes before writing. Sessions already planned but missing from the request are LEFT ALONE (see left_untouched); remove one with remove_planned_session. Check get_calendar and get_weekly_summary (planned) first so you do not plan what is already there. Every session gets a key gman-<ISO week>-<day>-<slug> (e.g. gman-2026W49-thu-ftp-test, sent as its external_id) and the tag g-man, so writing the same plan again finds the sessions by key and updates them instead of duplicating them (intervals.icu assigns its own uid, which is never used). Undo with undo_last_write (it removes the sessions this write added and restores the ones it changed). If the result has push_errors, tell the athlete: that session may not sync to Zwift or Garmin. Events the athlete made or that Zwift synced are never touched.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `week` | string | no | The ISO week, e.g. 2026W49. Optional; if given it must be the CURRENT week or the call is refused |
| `sessions` | object[] | yes | The week's sessions (1 to 14) |
| `dry_run` | boolean | no | Default TRUE: only show what would be written, write nothing. Pass false only after the athlete has said yes |
