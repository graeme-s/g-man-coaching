# Claude connector: G Man Coaching

This lets Claude (website, Mac app and phone app) read your intervals.icu data directly, by calling the Worker's MCP server. No copy and paste needed.

- Worker: `https://g-man-coaching.graemeshaw.workers.dev`
- MCP URL: `https://g-man-coaching.graemeshaw.workers.dev/mcp`
- Connector name: **G Man Coaching** (keep this exact name; the private claude.ai dashboard uses it too)

## Set-up

Do this once, on the claude.ai website.

1. Go to **Settings → Connectors → Add custom connector**.
2. Name: **G Man Coaching**. URL: the MCP URL above.
3. In the dialog, keep the detected defaults:
   - Authentication: **Sign in now**
   - OAuth client: **Register automatically** (dynamic client registration)
4. Do not choose "Use Claude's published identity" (the Worker has that option switched off) or "Use your own OAuth client". The GitHub OAuth app's client ID and secret live only in Cloudflare Worker secrets; you never enter them in Claude.
5. Click **Add**, then **Connect**. You will see:
   1. The Worker's consent page. Click **Allow**.
   2. The GitHub sign-in.
   3. A redirect back to Claude, with the connector shown as connected.

Only the GitHub login `graeme-s` (`ALLOWED_GITHUB_LOGIN` in `worker/wrangler.toml`) is accepted. Any other account sees "Not authorised" and gets no access.

Once added, the connector syncs to the phone and Mac apps. Enable it per chat (the tools/connectors menu in the chat) before asking questions.

## Tools

The tools in the table below are read-only and return data from intervals.icu. The only exceptions are the optional write tools, which do not exist unless the owner switches a group on (see "Write tools" below).

Every response has `as_of` (Europe/London time with offset, e.g. `2026-11-30T21:40:00+00:00`, `+01:00` in summer). Empty fields are left out rather than shown as null. Activity times are local. `get_snapshot` also has `last_activity_sync` and `last_wellness_sync`; `sync_source` says which intervals.icu field each came from, and "proxy" means it is only the newest record's time, not a real sync time.

| Tool | What it does |
| --- | --- |
| `get_snapshot` | Today's fitness (CTL, ATL, rampRate), wellness (weight, resting HR, HRV, steps, sleep) and the last 14 days of activities (probable duplicates left out). Sleep, HRV and resting HR on a date belong to the night before it, so `wellness` shows today's record only for hrv, restingHR, sleepSecs and steps: if the watch was not worn, they are missing, not filled from yesterday. `wellness_last_known` gives the latest of each (last 14 days) with its date, as context only. `wellness.steps` is steps so far today (a running count, not a daily total) with `steps_as_of` (when it was last updated, local time); `steps_yesterday` is yesterday's full total with its date; `steps_display` is `"yesterday"` before 12:00 Europe/London and `"today"` from 12:00, naming the figure to headline. Weight falls back to the most recent in 14 days (`wellness_dates.weight`). `wellness` also carries, only when today's record has a value, `avgSleepingHR`, `sleepScore`, `sleepQuality`, `hrvSDNN`, `respiration`, `spO2`, `readiness` (the device's own score, not ours), `soreness`, `fatigue`, `stress`, `mood`, `motivation`, `injury`, `comments` and `vo2max` (missing means not recorded, never zero; scales are not calibrated yet, so no interpretation). `wellness_fields_available` says, for each of those fields, on how many of the last 30 days it has data (`days_with_data`, out of `days_with_record`); information only, it does not change `readiness`. Every activity (in `recentActivities`, `list_activities` and `get_activity`) also carries `source` (ZWIFT, STRAVA, ...) and `can_edit_feedback` (false for Strava-imported activities, which the API cannot update). Also `possible_duplicates` and `duplicate_load_7d`, see below, `readiness`, see below, and `settings` (per sport VirtualRide / Ride / Run: `ftp`, `indoor_ftp`, LTHR, max HR, HR and power zones with names and watts, `w_prime`, `p_max`, sweet spot, Run `threshold_pace`, `updated`, plus resting HR and weight). Settings are read from intervals.icu sport-settings (`settings.source` = `"sport-settings"`, cached 1 hour). **`ftp` is the OUTDOOR FTP and `indoor_ftp` is the INDOOR (Zwift / VirtualRide) FTP**; power zone watts are from `ftp`, with `from_watts_indoor` / `to_watts_indoor` from `indoor_ftp`. If that call fails, the tool still works: settings come from the latest non-duplicate activity of each sport in the last 14 days, `settings.source` = `"activities (fallback)"` and `settings.sport_settings_unavailable` = `true` (no `indoor_ftp`, may lag a change made today). A sport with no settings at all is listed in `settings.missing_sports`. |
| `get_activity` | One activity in detail: `id` or `"latest"` (newest non-duplicate activity of the last 14 days), and `detail` = `"summary"` (default) or `"full"` (the raw intervals.icu record), and optional `include_intervals: true` (summary only, default off, so the normal answer is unchanged). With it, `intervals` lists each WORK interval in full (label, type, start and end time, moving time, average / max / normalised power, intensity, average and max HR, cadence, decoupling, W′ at start and end, zone, load; up to 40, `intervals_total` if cut) and `interval_groups` the groups of identical intervals. Use it for an FTP test or a structured session. If the interval data cannot be read you get the normal answer plus `intervals_unavailable: true`, never an error. Cached for 1 hour. Optional `best_efforts: [seconds, ...]` (up to 5, e.g. `[60, 300, 1200]`, summary only, default off): `best_efforts` = for each duration the best average power inside this ride (`watts`), when it started (`start_secs` from the ride start, `start_local`), `avg_hr`, `max_hr` and `decoupling` (only for 10 minutes or more), e.g. `{secs: 1200, watts: 262.4, start_secs: 600, start_local: "2026-11-29T18:10:00", avg_hr: 168, max_hr: 181, decoupling: 2.5}`. For an FTP test or a race ask `[1200]` and use 95% of the 20-minute power as a guide, then compare it with Intervals' own eFTP. An entry can be `{secs, too_short: true}`, `{secs, unavailable: true}` or carry `hr_unavailable: true`; if nothing can be read you get the normal answer plus `best_efforts_unavailable: true`, never an error. Cached for 1 hour. Summary: name, type, local start, time, distance, elevation; avg and normalised power, IF (a percentage, 82.5 = 0.825), VI, loads, eFTP; HR, cadence; decoupling, power:HR, W′ depletion, joules above FTP; time in power and HR zones; interval summary; segment efforts, up to 20 (name, segment id, start, duration, distance, avg and normalised power, avg and max HR, decoupling for segments of 10 minutes or more, and W′ balance `wbal_start` / `wbal_end`, `max_watts`, `intensity` (% of FTP), `average_gradient`), taken from intervals.icu's own interval-stats for the first 15 segments (`stats_source: "interval-stats"`) and otherwise worked out from the ride's second-by-second data (`stats_source: "streams (fallback)"`, without the W′ and the other new fields); `segment_stats_unavailable` if neither could be read for a segment, then name only; `segments_unavailable` if the segment list could not be read; source; `is_duplicate`; `is_race` (from the name: "Race:" or "Zwift Racing League"); RPE, feel and notes if logged. Replaces `get_latest_activity`. |
| `list_activities` | Activities for the last `days` days (1 to 90, default 14). Optional `type` keeps one intervals.icu activity type (exact name, case-insensitive, e.g. `Ride`, `VirtualRide`, `Run`; a list also works). Probable duplicates are left out unless `include_duplicates` is true. Activities here and in `get_snapshot.recentActivities` carry `trainingLoad` (`icu_training_load`, the load that feeds CTL/ATL: power-based when the activity has power, otherwise HR-based), `hrLoad` (heart-rate load only, so it can differ on a power ride) and, when present, `avgPower` and `normalisedPower` (W). |
| `get_trends` | Direction of travel for weight, HRV, resting HR, sleep, eFTP, fitness (CTL), fatigue (ATL), form (`form`, points) and form as a percentage of CTL (`form_pct`), ramp rate (`ramp`, CTL points per week) daily `steps` (with a 7-day average) and `z2_efficiency` (aerobic efficiency) over the last `days` days (1 to 365, default 90). Optional `metrics` list. eFTP is the `icu_rolling_ftp` of the latest non-duplicate Ride or VirtualRide of each day, carried forward (`source` says so; falls back to wellness `sportInfo`, flagged, if no activity has it). For the noisy metrics (weight, HRV, resting HR, sleep, steps) `change7d` / `change28d` compare averages of the days that have data around each point (`change28d_basis` shows the dates and how many values; `low_data: true` = fewer than 3 on a side, treat as indicative). For `steps`, today is left out of `rolling7`, `avg7`, `change7d` and `change28d` (today's count is partial; the averages and changes use completed days up to yesterday); today's raw value stays in `series`. "Flat" bands: ramp ±1 per week, steps ±1,000 per day (7-day average), z2_efficiency ±0.03 W/bpm. `z2_efficiency` is each indoor ride's Z2 power:HR (`icu_power_hr_z2`, watts per bpm; higher = fitter): only non-duplicate rides with real power and at least 20 minutes in Z2 count (two on one day are averaged). It has no `rolling7`; `avg7` is the mean of the rides in the last 7 days and `change7d` / `change28d` use the same available-days method as the noisy metrics (expect `low_data: true` with few rides). |
| `get_weekly_summary` | Consistency per ISO week (Monday to Sunday, Europe/London) for the last `weeks` weeks (1 to 26, default 8), the current week included as `in_progress`. Optional `target` (default 5). A **session** is a ride, a run (parkrun included) or a strength session (type `WeightTraining`) of 15 minutes or more; walks, hikes, short strength and duplicates do not count. Per week: `sessions`, `hit` (sessions at or above target), `counts_by_type`, hours, distance and load for rides, runs and strength, `strength_sessions`, and `time_in_zone`: power zones for indoor rides (rides with power; there is no outdoor power meter) and heart-rate zones for outdoor rides and runs. Also `current_streak` (completed weeks in a row that hit the target; this week adds 1 once it has hit) and `this_week` (sessions, target, remaining). Empty weeks are listed with zeros. Planned vs done: for the current week it also lists the sessions the plan tools wrote (`planned.sessions`, with `anchors_planned`, `anchors_done`, `bonus_planned`, `bonus_done`); a session is done when an activity of the same sport family happened the same day. `planned_unavailable: true` means the calendar could not be read. |
| `get_power_curve` | Best power (W) for each window in days (default 42 and 90, ending today, Europe/London dates) at each duration (default 5 s, 1, 3, 5, 10, 20 and 60 min), with the date and activity id each best was set. **Indoor only**: counts non-duplicate rides with real power (a watts stream or `device_watts`), because there is no outdoor power meter; `type`, `trainer` and `latlng` are never used (Zwift rides carry a virtual `latlng`). Durations with no data are left out. `source` says which data path was used and `excluded_efforts` counts bests set by a duplicate or a ride without power. Cached for 1 hour. |
| `get_aerobic_efficiency` | Is aerobic fitness improving? `window_days` (default 28, max 180) compares the heart rate at 150, 175, 200 and 225 W over the last N days with the N days before (Europe/London dates), from intervals.icu's power-vs-HR curve (sport type VirtualRide, so indoor rides with a power stream; two requests, cached for 1 hour). Each bucket has `current` and `previous` as `{bpm, minutes}`; a bucket with under 10 minutes in a window is left out. When both exist: `change_bpm` (negative = heart rate fell = fitter) and `direction` (`down` = better, `up` = worse, `flat` = within 2 bpm; the 2 bpm band is our own choice, not the coach's). `aerobic_efficiency_unavailable: true` (no buckets) if intervals.icu could not be read. |
| `get_activity_window` | Stats for part of one ride: `id`, `start` and `end` (default: whole ride; `end` optional) as seconds from the start or, with `unit: "metres"`, as a distance range. Returns duration, average and normalised power (30 s rolling average), average and max HR, power:HR (average power / average HR) and decoupling (Pw:HR of the first half vs the second half of the window; positive = drift). Use it to read decoupling without a post-race cooldown, or to split out a climb. The numbers are intervals.icu's own (`source: "interval-stats"`), which also adds `max_watts`, `average_watts_kg`, `intensity` (% of FTP), `training_load`, `joules`, `joules_above_ftp`, `min_heartrate`, `wbal_start` / `wbal_end` (W′ balance in joules at the start and end of the window), `average_cadence`, `zone`, `average_gradient` and `total_elevation_gain`. If interval-stats can't be read you get today's numbers worked out from the ride's second-by-second data with `source: "streams (fallback)"` (no extra fields), never an error. Power is left out if the ride has no power. Errors: window outside the ride, end not after start, under 60 s, or metres without a distance stream. Cached for 1 hour (a fallback answer is not cached). |
| `get_calendar` | Races (`RACE_A` main goal, `RACE_B`, `RACE_C`), illness (`SICK`), injury (`INJURED`), holidays (`HOLIDAY`) and notes (`NOTE`) from the intervals.icu calendar: `days_back` (default 14, max 365) and `days_ahead` (default 28, max 366), Europe/London dates. Each event has `id`, `uid`, `external_id`, `start_date_local`, `end_date_local` (multi-day only), `category`, `name`, `description` (cut at 1000 characters), `type`, `tags` and `gman_owned` (true when the `uid` or `external_id` starts with `gman-` or the tag `g-man` is present, i.e. an entry this connector created; everything else is yours and is never changed). Planned workouts and plan entries are never shown. `events: []` is an empty calendar; `calendar_unavailable: true` means intervals.icu could not be read (no `events` key then). One read, cached 15 minutes. `get_snapshot` also gives `next_race` (`name`, `date`, `category`, `days_until`) and `days_to_next_race` for the next race within a year (a race today counts as 0); both are left out when none is booked, and `calendar_unavailable: true` means the calendar could not be read. |

### Write tools (off by default)

Claude can change data in intervals.icu only through the write tools. They are **not registered at all** unless their group is listed in `WRITE_GROUPS` in `worker/wrangler.toml`, which ships empty (`WRITE_GROUPS = ""`), so by default Claude cannot write anything.

| Group | Tools | Tier |
| --- | --- | --- |
| `thresholds` | `update_threshold_settings` | `confirm` |
| `calendar` | `add_calendar_event` | `tell` |
| `notes` | `add_activity_note`, `set_activity_feedback` | `tell` |
| `plan` | `write_week_plan` | `confirm` (first write of each week) |
| `plan` | `update_planned_session`, `remove_planned_session` | `tell` |
| `wellness` | `set_wellness_notes` | `tell` |
| any group | `undo_last_write` (listed when at least one group is on) | `confirm` |

**The `wellness` group is built but stays OFF** until its scale has been calibrated (see `set_wellness_notes` below). **The `plan` group is built but stays OFF** until one test workout has been checked on the devices (see below).

- **Tiers.** `confirm`: Claude calls the tool with `dry_run: true`, shows you the before and after values, and writes only after you say yes. `tell`: Claude writes, then tells you what it wrote and whether it can be undone.
- **`dry_run` defaults to true** on every write tool. A dry run does all the reads and checks and shows exactly what would be sent, but sends nothing and saves nothing.
- **`update_threshold_settings({ sport, ftp?, indoor_ftp?, lthr?, max_hr?, dry_run })`**: `sport` is `Ride`, `VirtualRide` or `Run`. It reads the current settings first and changes only the fields you give. A change of more than 15% either way from the current value is refused (no override). Heart-rate zones are recalculated only when `lthr` or `max_hr` changes. After a real write it reads the settings back and lists anything else that changed in `unexpected_changes`. Example dry run: `Ride: ftp 263→257 W, indoor_ftp 257→262 W (dry run, nothing written)`. **Zwift, Garmin and Strava FTP still have to be updated by hand.**
- **`add_calendar_event({ category, start_date, end_date?, name, description?, dry_run })`** (group `calendar`, tier `tell`): adds ONE entry to your intervals.icu calendar. `category` is only `SICK`, `INJURED`, `HOLIDAY`, `NOTE`, `RACE_A`, `RACE_B` or `RACE_C` (never a workout or plan entry); dates are `YYYY-MM-DD`. Claude writes it, then tells you in one line what it added and that it can be undone, e.g. "Added SICK 2 to 6 Nov (can be undone)". Every entry is stamped as Claude's own (id starting `gman-`, plus the tag `g-man`), and asking for the same entry again updates it instead of adding a copy. It cannot edit or delete anything else. `get_calendar` shows the new entry straight away.
- **`write_week_plan({ week?, sessions[], dry_run })`** (group `plan`, tier `confirm`): writes the current week's sessions onto your calendar in one call. Each session has a `date`, a `kind` (`anchor` = must happen, written as a WORKOUT; `bonus` = optional, written as a NOTE), a `name`, and for anchors a `type` (`Ride`, `VirtualRide`, `Run`, `WeightTraining`) with optional `duration_minutes` and `indoor`, plus a plain-text `description`. **Only the current Monday-to-Sunday week (Europe/London) is accepted**; any other date is refused. Claude shows you the dry run and writes only after you say yes. If the week already has sessions from this connector the same call is an update (it shows exactly what changes); sessions not in the new list are left alone. Every session is stamped as Claude's own (id like `gman-2026W49-thu-ftp-test`, plus the tag `g-man`), so repeating a plan updates it instead of duplicating it.
- **`update_planned_session({ uid, changes, dry_run })`** (group `plan`, tier `tell`): moves (to another day of this week) or edits ONE session Claude wrote. **`remove_planned_session({ uid, dry_run })`** (tier `tell`) removes one. Claude does it, then tells you in one line, and both can be undone. Only sessions whose id starts `gman-` AND that carry the tag `g-man` can be changed; your own entries and Zwift-synced events are never touched, and there is no way to delete a range.
- **Before the `plan` group is switched on:** do ONE test workout and check it reaches Zwift and Garmin (and that intervals.icu shows no `push_errors`). **This is still to do.** Until then the group stays off in `wrangler.toml`.
- **`add_activity_note({ activity_id, text, dry_run })`** (group `notes`, tier `tell`): posts one comment on an activity. **A note cannot be undone** (intervals.icu has no way to delete an activity comment), so Claude tells you that every time and corrects a mistake with a follow-up note. Notes are for training content only (tactics, numbers, lessons): no health, family or work details, because anyone who can see the activity may see its comments; anything personal belongs in the private wellness comments. Text up to 2000 characters.
- **`set_activity_feedback({ activity_id, rpe?, feel?, add_tags?, dry_run })`** (group `notes`, tier `tell`): sets RPE, feel and/or adds tags on one activity, and nothing else on the activity. Tags are read, added to and written back, never removed or replaced. The result gives the previous RPE, feel and tags. Not possible on Strava-imported activities (see `can_edit_feedback` below): Claude refuses those up front, and never retries if intervals.icu refuses. **The scales are not confirmed yet** (RPE assumed 1 to 10, feel 1 to 5 with the good end unknown); they must be read back from real activities before the `notes` group is switched on.
- **`set_wellness_notes({ date, soreness?, fatigue?, stress?, mood?, motivation?, injury?, comments?, include_raw?, dry_run })`** (group `wellness`, tier `tell`): logs how you say you feel on `date` (today or up to 7 days back, Europe/London, never the future) in your PRIVATE intervals.icu wellness record, then Claude tells you in one line, e.g. "Logged soreness: moderate, comment added (can be undone)". The subjective fields take WORDS, not numbers: soreness, fatigue, stress and injury take `none / low / moderate / high / extreme`; mood and motivation take `very_low / low / moderate / high / very_high`. Only these seven fields can ever be written; device data (weight, resting HR, HRV, sleep, steps, SpO2 and so on) is refused in code. `comments` are APPENDED as a new line prefixed `[Claude 2 Dec]` (the day of writing); existing text is never replaced. These comments are private, so personal context (illness, family, work stress) goes here and not in activity notes. The result gives the previous and new values (with words), and undo restores the previous values and the exact previous comment text (it refuses if the day was changed again since). A dry run also returns `raw_today`, today's raw stored numbers, and the assumed scale. **THE SCALE IS UNCONFIRMED.** The word-to-number table (assumed 1 to 5, higher number = more) is in ONE place, `worker/src/wellnessscale.ts`. **Before enabling the `wellness` group, calibrate it:** set each of soreness, fatigue, stress, mood, motivation and injury once by hand in Intervals (lowest and highest option), read the numbers back (`raw_today` in a dry run), and correct that table.
- **`undo_last_write({ dry_run })`** puts back the previous values of the most recent write (kept for about 30 days; it refuses if you changed the same values again since). For a calendar entry it deletes the entry Claude added (only if its id starts `gman-` and it has the `g-man` tag), or puts back the earlier version if the write had updated an existing one. For a weekly plan it removes the sessions that write added and puts back the ones it changed (or a removed one). For activity feedback it restores RPE and feel and removes only the tags that write added. A note is never undoable, and `undo_last_write` says so. Each real write saves one small record in the existing login KV store under `undo:`.
- **Guard rails in code.** All writes go through one function that allows only listed endpoints and fields (for thresholds: `ftp`, `indoor_ftp`, `lthr`, `max_hr` on a single sport) and refuses a ban list (deleting activities, range deletes of events, bulk-delete, creating or deleting sport settings, `mark-done`, `apply-plan`, wellness device fields).
- **To switch a group on:** a one-line PR changing `WRITE_GROUPS = "thresholds"` in `worker/wrangler.toml`, approved by the owner after a live dry run (issue #57). Several groups: `"thresholds,calendar"`.
- **claude.ai permission setting.** In claude.ai, open the connector's tool permissions and set the write tools that change thresholds (and later the plan) to **Ask**, so claude.ai also asks before each call. Tools in the `tell` tier (calendar, notes, wellness) can be set to Always allow.

### Duplicate activities

HealthFit (Apple Watch) can record a second copy of a Zwift or Garmin ride. An activity is flagged as a probable duplicate when it overlaps another by more than half its length and is either from HealthFit or has heart rate only (no power, no GPS) while the other has power or GPS. Flagged activities are hidden from `get_snapshot` and `list_activities`, and listed in `get_snapshot.possible_duplicates` (id, name, date, source, load, duplicate_of) with `duplicate_load_7d`, their total load over the last 7 days. Nothing is deleted.

Limitation: CTL, ATL and form come from intervals.icu and still include the duplicate's load. To fix them, delete the duplicate in intervals.icu.

### Form bands

Form zones: `transition` (above +20), `fresh` (+5 to +20), `grey` (−10 to +5), `optimal` (−30 to −10), `high_risk` (below −30). Edges: +20 is fresh, +5 is fresh, −10 is grey, −30 is optimal (the upper edge of each lower band is exclusive). The same numbers are read as percent of CTL (default) or as points. Switch with `FORM_BAND_MODE = "percent"` or `"absolute"` under `[vars]` in `worker/wrangler.toml`, then redeploy. Example: CTL 30, ATL 45 is −15 points (`optimal` in absolute mode) but −50% (`high_risk` in percent mode). `get_trends` `form` and `form_pct` carry a `zone` for the latest day under the configured mode.

## Example prompts

- "How's my form today?"
- "Summarise my last 2 weeks of training."
- "What did I do in my last activity and how hard was it?"
- "Show me my last activity in detail."
- "How did the intervals go in my last race? Any segment efforts?"
- "How are my weight and HRV trending over the last 3 months?"
- "Is my fitness going up or down, and am I getting more tired?"
- "Has my eFTP changed this year?"
- "Is my Z2 efficiency (power per heartbeat) improving?"
- "What is my heart rate at 175 W compared with the month before?"

## Re-authorising

Remove the connector in Settings → Connectors and add it again. To cut off access completely, also revoke the GitHub OAuth app at GitHub → Settings → Applications.

## Troubleshooting

### "Couldn't register with G Man Coaching's sign-in service"

Usually the Worker returns Cloudflare `error code: 1101`, and the Worker log says `KV put() limit exceeded for the day`.

- Cause: the Cloudflare free plan allows 1,000 KV writes per day across the whole account (shared with your other Workers). The limit resets at 00:00 UTC. Registering a client needs a KV write.
- Check: Cloudflare dashboard → Workers & Pages → g-man-coaching → Logs.
- Fix: reduce KV writes from other Workers, wait for the reset, or move to the Workers Paid plan.

To test registration directly (expect HTTP `201`):

```
curl -s -i -X POST https://g-man-coaching.graemeshaw.workers.dev/register \
  -H "Content-Type: application/json" \
  -d '{"client_name":"test","redirect_uris":["https://claude.ai/api/mcp/auth_callback"],"token_endpoint_auth_method":"none"}'
```

### Blank page when visiting `/mcp` in a browser

Expected. Without a token the endpoint returns 401 with no body.

### "Not authorised" after the GitHub sign-in

You signed in with a GitHub account other than `graeme-s`. Sign out of GitHub (or use the right browser profile) and connect again.

### redirect_uri mismatch at GitHub

The GitHub OAuth App's Authorization callback URL must be exactly `https://g-man-coaching.graemeshaw.workers.dev/callback`.

## Private dashboard

The owner's dashboard is a private claude.ai page that reads the same connector, so it shows the same numbers Claude sees. It has no public web address and there are no open data URLs: all data goes through the sign-in protected `/mcp` connector.

## Readiness

`get_snapshot.readiness` answers "does a test or hard session go ahead today?". It is worked out from the last 60 days of intervals.icu wellness data (nothing is stored). Use it whenever that decision comes up.

- Baselines: HRV 60-day mean, sample SD and normal range (mean ± 1 SD), plus the 7-day average and today's value; resting HR 60-day mean, 7-day average and today. A baseline needs at least 14 days of data, otherwise it is left out with a `reason`.
- Flags: `hrv_low` (today's HRV below the normal range), `rhr_up` (resting HR 5+ bpm above the 60-day mean today and yesterday), `short_sleep` (under 6 h last night). These three read today's record only (intervals.icu stores overnight values on the date you wake up: confirmed 1 Dec 2026). If a value is missing the flag is unknown, and `hrv` / `restingHR` / `sleep` carry `status` (`recorded`; `pending` = missing before 10:00 London time, probably just not synced yet; `not_recorded` = missing from 10:00 on, watch not worn or sync failed), `recorded_today` (`recorded_last_night` for sleep) plus `last_known` (older reading and its date, context only), `form_high_risk` (form zone is `high_risk`: form below −30). By default form is read as a percentage of CTL, (CTL − ATL) / CTL × 100, so the flag means below −30%; `readiness.form` gives `value` (points), `percent`, `zone` and `mode`.
- `status`: red = 2 or more flags, or `form_high_risk`; amber = 1 flag; green = none. Only known flags count. A flag that is missing from the output is unknown (no data), not false; `pending_flags` counts flags unknown only because sleep, HRV or resting HR is still pending (before 10:00 local; the cut-off is `OVERNIGHT_PENDING_UNTIL` in `src/readiness.ts`), and `unknown_flags` counts the rest (not_recorded overnight values from 10:00, plus other gaps such as too little baseline data); neither counts towards the status. `summary` is a one-line version, e.g. "GREEN: no flags raised; sleep pending (usually syncs by 10am)." or "GREEN: no flags raised; 1 of 4 flags unknown (no sleep recorded last night)." A pending GREEN can still change once the data syncs.
- Confirmed with real data: last night's sleep is on today's wellness record; yesterday's record is the night before last and is never used as "last night".

## Release safety (issue #44)

- Tool output may gain fields or tools; it never loses or renames them. `worker/test/contract.test.ts` pins the fields the dashboard relies on for every tool, and CI fails if one disappears or changes type (see "Changing tool output" in `worker/README.md`).
- After each deploy a smoke test checks `/health` and `/.well-known/oauth-authorization-server`; if it fails the previous Worker version is restored automatically and the deploy job fails.
