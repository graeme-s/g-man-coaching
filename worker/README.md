# g-man-coaching Worker

Cloudflare Worker (name: `g-man-coaching`) that holds the intervals.icu API key and serves your data to Claude through the OAuth-protected MCP connector at `/mcp`. The only other public routes are `GET /health` and the sign-in/OAuth routes. Every other path, including `/` with any query, answers 404 `{ "error": "not found" }`, so no health data can be read without signing in.

## Local development

```
cd worker
npm install
cp .dev.vars.example .dev.vars   # then put your real values in .dev.vars (git-ignored)
npm run dev                      # http://localhost:8787/health
npm test                         # run the tests
```

## How the data behaves

(Issue #14 fixed these on purpose; they were not verified against real intervals.icu data when written.)

- `get_activity` with `"latest"` returns the activity with the newest start time (`start_date_local`, else `start_date`), not just the first one listed. `recentActivities` and `list_activities` are sorted newest first.
- HRV tries `hrv`, then `hrv4TrainingHRV`, then `hrvSDNN` (the list `HRV_FIELDS` in `src/intervals.ts`), in both the snapshot and trends.
- If intervals.icu answers with an error status, the MCP tool returns an error saying `intervals.icu returned <status>`. The API key is never included.
- Missing wellness and activity fields are `null`, not left out.
- "Today" and the date windows use the athlete's timezone: the `TIMEZONE` var in `wrangler.toml` (default `Europe/London`), not UTC.
- Fitness (CTL/ATL/rampRate) comes from the last day that actually has a `ctl` value (missing counts as no value).

## Trends (`get_trends`)

`get_trends({ days: 90, metrics: ["weight", "hrv"] })` returns the direction of travel for weight, hrv, restingHR, sleepSecs, eftp, ctl, atl, form, form_pct, ramp (wellness `rampRate`) and steps (code: `src/trends.ts`). `days` defaults to 90 and is clamped to 1-365. `metrics` is a comma-separated list (default: all); an unknown name gives 400 `{ "error": ... }`.

Per metric: `series` (daily, missing days `null`), `rolling7` (weight, hrv, restingHR, sleepSecs, steps only; needs 4 of 7 days), `current`, `avg7`, `change7d`, `change28d`, `change28d_basis` and `low_data` (noisy metrics only), and `direction` (`up` / `down` / `flat`, from `change28d` against the thresholds in `FLAT_THRESHOLDS`). For weight, hrv, restingHR, sleepSecs and steps the change is between averages of the days that have data: now = last 7 days (last 14 if empty); then (28d) = 7 days centred on 28 days ago, widened to +-7 days, then the week 36-42 days back, never further; then (7d) = the 4 to 6 days just before the last 7 (never overlapping). `change28d_basis` gives `now_from/now_to/now_n/then_from/then_to/then_n`; `low_data: true` means either side has under 3 values. No data within those limits leaves the change and `direction` out. `avg7`/`rolling7` still need 4 of 7 days. For `steps` only, TODAY is excluded from `rolling7` (today's point is null), `avg7` and both changes (today's count is partial), so "the last 7 days" end yesterday; the raw value stays in `series` and `current` (issue #38). ctl, atl, form, form_pct, ramp and eftp compare exact days as before. The worker fetches 42 extra days before the window so the look-back always has data. eftp is a step series (carries the last value forward) read from the activities' `icu_rolling_ftp` (latest non-duplicate Ride or VirtualRide per day, confirmed by the coach), with `source` on the metric; the wellness `sportInfo` guess is only a flagged fallback when no activity has a value. Flat bands for ramp (±1 per week) and steps (±1,000 per day, on the 7-day average) are confirmed by the coach; ctl and atl are already smoothed by intervals.icu; form is `ctl - atl`; form_pct is `(ctl - atl) / ctl * 100`; form and form_pct also carry a `zone` (see Form bands). One intervals.icu wellness call per request, plus one activities call (in parallel) only when eftp is requested; results are cached for 1 hour with the Workers Cache API (not KV).

The intervals.icu field names are listed in one table at the top of `src/trends.ts`. Wellness names (and the eftp `sportInfo` fallback) were not checked against real data, so verify them if a metric comes back empty; `icu_rolling_ftp` is confirmed.

## MCP server (`/mcp`)

Streamable HTTP MCP endpoint built with the Cloudflare Agents SDK (`McpAgent`, code in `src/mcp.ts`, tools in `src/tools.ts`). Read-only tools; each returns `structuredContent` (with an `outputSchema`) plus the same JSON as text. Every response has `as_of` (Europe/London offset, `TIMEZONE` var), empty fields (null, "", {}, []) are stripped by one helper (`src/clean.ts`; empty `recentActivities`/`activities`/`series` stay `[]`), activities carry `startLocal`, `trainingLoad` (`icu_training_load`, feeds CTL/ATL), `hrLoad` (HR only), `avgPower` (`icu_average_watts`) and `normalisedPower` (`icu_weighted_avg_watts`; the last three are left out when absent; `get_weekly_summary` sums `icu_training_load`), and raw UTC timestamps in `get_activity` with `detail: "full"` become local time. `get_snapshot` adds `last_activity_sync`, `last_wellness_sync` and `sync_source`; the guessed intervals.icu field names are in one table, `SYNC_FIELDS` in `src/snapshot.ts` (ASSUMPTIONs; falls back to the newest record, flagged as a proxy):

- `get_snapshot`: today's fitness (CTL/ATL/rampRate), wellness and last 14 days of activities, plus `readiness` (below).
- `get_activity({ id, detail? })`: `id` is an activity id or `"latest"`; `detail` is `summary` (default) or `full` (raw record). See below. Replaces `get_latest_activity`.
- `list_activities({ days, type?, include_duplicates? })`: activities for the last `days` days (default 14, max 90); `type` (string or list) is an exact intervals.icu type, case-insensitive, applied after duplicates are removed.
- `get_trends({ days?, metrics? })`: direction of travel for each metric (default 90 days, max 365; metrics default to all).
- `get_weekly_summary({ weeks?, target? })`: sessions, hours, load and time in zone per ISO week (below).
- `get_power_curve({ windows?, durations? })`: best watts per window and duration, with date and activity id (below).
- `get_activity_window({ id, start?, end?, unit? })`: stats for part of one ride, by seconds or metres (below).

**Activity detail** (`src/activity.ts`, issue #22): `get_activity` returns `{ detail, activity }`. `"latest"` = the newest non-duplicate activity in the 14-day list (one list call). An id = `GET /activity/{id}` plus a +/-1 day activities list for the duplicate flag (`findDuplicates`). The summary mapping is one table (`SIMPLE_FIELDS`) in `src/activity.ts`; the fields come from the coach's confirmed names (30 Nov 2026). `intensity_factor_pct` is IF as a percentage (82.5), not converted. `is_race` is from the NAME ("Race:" or "Zwift Racing League", any case), never the `race` field. Segments: only when `has_segments` is true, ONE segments call plus ONE streams call (the same streams call and maths as `get_activity_window`, parsed once). CONFIRMED live (1 Dec 2026): a segment effort is `{id, start_index, end_index, name, segment_id, starred}` with NO time, power or HR; the indices are positions in the 1 Hz streams. For each segment (max 20, `segments_total` says if cut) the worker gives `{name, segment_id, start_secs, duration_secs, distance_metres, avg_watts, normalised_power_w, avg_hr, max_hr}`, plus `decoupling_pct` for segments of 10 minutes or more. The end index is INCLUDED (indices 10 to 69 = 60 s). If the streams call fails the names are still returned with `segment_stats_unavailable: true`; if the segment list fails, `segments_unavailable: true`. `detail: "full"` no longer returns `segments_raw` (shape now known) and makes no segments call. No KV, no cache, at most 5 GETs. ASSUMPTIONS to check with real data: single-activity endpoint `GET /api/v1/activity/{id}` (API root, not under `/athlete/`); `distance` falls back from `icu_distance`; rider-logged fields `icu_rpe`, `feel`, `description` (notes); the list endpoint returns full records (zone times, `interval_summary`), otherwise `"latest"` needs a follow-up GET by id. CPU: the work is one mapping over about 25 fields plus one duplicate check over a 14-day list, which should be well inside 10 ms. Segments add one streams parse plus per-segment maths: measured in `test/window.bench.test.ts` at about 1-2 ms for a 3 h ride with 10 segments (dev machine; timer resolution is 1 ms).

**Activity window** (`src/window.ts`, issue #26): `get_activity_window({ id, start = 0, end = end of ride, unit = "seconds" | "metres" })`. ONE streams GET (read-only, no KV); the answer is cached 1 hour in `caches.default` (key = id + start + end + unit). Returns duration, average and normalised power (30 s rolling average, 4th-power mean, 4th root), average and max HR, `power_hr` (average power / average HR) and `decoupling_pct` ((first half Pw:HR - second half Pw:HR) / first half x 100; positive = drift), plus the first and second half Pw:HR. Seconds windows are `start <= t < end`; metres windows include the end sample. Samples that aren't 1 s apart are resampled to 1 per second before the maths. Power fields are left out when there is no power stream (HR is still computed); a window in metres without a distance stream, a window outside the ride, `end` not after `start`, or a window under 60 s is a tool error with a clear message. ASSUMPTIONS to check with real data (one `STREAMS` table at the top of `src/window.ts`): endpoint `GET /api/v1/activity/{id}/streams?types=time,watts,heartrate,distance` (API root, not under `/athlete/`); the answer is an array of `{ type, data: number[] }` (an object keyed by type is also accepted); stream names `time` (seconds), `watts`, `heartrate`, `distance` (metres, never decreasing). **CPU:** `test/window.bench.test.ts` uses a 3 h ride at 1 Hz (10,800 points of four streams): JSON parsing plus all the maths measured about 1-5 ms per call on a dev machine (maths alone about 2 ms, parsing about 1 ms), under the 8 ms comfort line but `performance.now()` there only approximates Workers CPU time and a real payload may be bigger than the fixture's, so check the Workers CPU metric after the first real calls. If it goes over 10 ms the tool needs Workers Paid ($5/month); the owner has said that upgrade is acceptable for this feature. The dashboard tile is skipped.

**Weekly summary** (`src/weekly.ts`, issue #24): `get_weekly_summary({ weeks = 8 (1-26), target = 5 })`. ONE `getActivities` call for the whole range (read-only, no KV). ISO weeks Monday-Sunday by each activity's local start date (`start_date_local`, else the UTC start converted to `TIMEZONE`); the current week is included with `in_progress: true`; every week is present, empty ones with zeros. Flagged duplicates (`splitDuplicates`) are left out of everything. Per week: `sessions`, `target`, `hit`, `counts_by_type` (every non-duplicate activity, walks included), `by_sport` {ride, run, strength} with `hours`, `distance_km`, `load` (counted sessions only), `strength_sessions`, `time_in_zone` {`power_secs`, `hr_secs`, zone 1 first}. Plus `current_streak` (completed weeks in a row that hit; the in-progress week adds 1 only once it has hit and never breaks the streak) and `this_week` {sessions, target, remaining}. Session = a ride (type ends in `Ride`), a run (`Run`, `VirtualRun`, `TrailRun`) or a `WeightTraining` session of 15+ min (moving or elapsed time); walks, hikes and other types are not sessions. Zones: a ride with real power (`watts` in `stream_types`, or `device_watts` true; `hasPower` from `src/duplicates.ts`) is indoor and uses power zones (`icu_zone_times`, ids `Z1`..), because the athlete has no outdoor power meter and Zwift rides also carry a virtual `latlng` stream; other rides and runs use HR zones (`icu_hr_zone_times`); `type` and `trainer` are never used. Field names are in the `WEEKLY_FIELDS` table at the top of `src/weekly.ts`. ASSUMPTIONS to check with real data: strength type is `WeightTraining` (not yet seen); `icu_zone_times` ids look like `Z1`; `icu_distance` else `distance`. CPU: `test/weekly.bench.test.ts` runs 26 weeks and 248 activities (including HealthFit copies); about 2-5 ms per call on a dev machine with `performance.now()` (includes JSON and output cleaning). That only approximates Workers CPU time, but is comfortably under 10 ms. `findDuplicates`/`splitDuplicates` use a sweep (sort by start, compare only overlapping activities) instead of comparing every pair, with the same results (checked against a naive version in `test/duplicates.test.ts`).

**Power curve** (`src/powercurve.ts`, issue #25): `get_power_curve({ windows = [42, 90] (days, each ending today, up to 5), durations = [5, 60, 180, 300, 600, 1200, 3600] (seconds, up to 10) })`. Per window: the best watts at each duration plus the local date and activity id it was set (a duration with no data is left out). Read-only, no KV; the result is cached 1 hour in `caches.default` (key = today + windows + durations). **Indoor rule:** only non-duplicate rides (`splitDuplicates`) with real power (`hasPower`: `watts` in `stream_types`, or `device_watts` true) count, because the athlete has no outdoor power meter and Zwift rides also carry a virtual `latlng`; `type`, `trainer` and `latlng` are never used. **At most 2 intervals.icu requests, no streams:** request 1 is `getActivities` over the longest window (candidate rides, dates). Then `source` says which path was used: (a) if the activity records carry their own curve (`icu_power_curve` or `power_curve`, `{ secs[], watts[] }`), the bests are computed from those, 1 request in total and the rule applies exactly; (b) otherwise ONE athlete-level request, `GET /athlete/{id}/power-curves?type=Ride,VirtualRide&curves=r.<from>.<to>,...` (all windows together). LIMITATION of (b): that endpoint can't apply our rule, so each best is checked against the candidate rides and a best set by a duplicate or a ride without power is left out and counted in `excluded_efforts` (in practice HealthFit copies and outdoor rides have no power, so nothing is excluded). ASSUMPTIONS to check with real data (all in the `POWER_CURVE` table at the top of the file): whether activity records have a curve field at all (likely not, then path b runs); the path `power-curves`, the `type` and `curves=r.<from>.<to>` query formats; the response shape `{ list: [{ secs[], watts[] (or values[]), activity_id[] }] }`, one entry per curve in request order; that `secs` contains the exact durations asked for (otherwise that duration is omitted). CPU: `test/powercurve.bench.test.ts` (104 activities over 90 days) measures about 1-2 ms per call for path b and about 5-9 ms for path a with 78 full curves of 900 points (mostly JSON parsing; unlikely in practice because the list endpoint rarely carries curves); `performance.now()` on a dev machine only approximates Workers CPU time.

**Readiness** (`src/readiness.ts`, issue #20): `get_snapshot.readiness` is computed on the fly from ONE `getWellnessRange` call for the 60 days ending today (nothing stored, no KV). HRV and resting HR baselines (60-day mean; HRV also sample SD, normal range mean ± 1 SD), 7-day averages, and four flags: `hrv_low`, `rhr_up` (5+ bpm above the mean on today and yesterday; unknown if today has no resting HR), `short_sleep` (< 6 h) and `form_high_risk` (form zone `high_risk`: form < −30, as % of CTL by default). A baseline needs 14+ days of data. Status: red = 2+ true flags or `form_high_risk`; amber = 1; green = 0; unknown flags (missing data) never count. They are split in two (issue #39): `pending_flags` = unknown only because an overnight value (sleep, HRV, resting HR) is missing before `OVERNIGHT_PENDING_UNTIL` = `"10:00"` local time (`src/readiness.ts`, Europe/London unless TIMEZONE says otherwise), and `unknown_flags` = every other unknown (overnight values still missing from 10:00, plus e.g. too little baseline data or no form data); known + pending + unknown = 4. Zero counts are omitted from tool output because empty fields are stripped. `hrv.status`, `restingHR.status` and `sleep.status` are `recorded`, `pending` (missing, before 10:00) or `not_recorded` (missing, from 10:00). The summary distinguishes them, e.g. "sleep pending (usually syncs by 10am)" vs "1 of 4 flags unknown (no sleep recorded last night)". Overnight values (sleep, HRV, resting HR) are stored on the wake-up date (CONFIRMED 1 Dec 2026: no watch worn the night of 30 Nov -> 1 Dec, and 1 Dec has no sleep; 30 Nov's 6.1 h is the night of 29 -> 30 Nov), so "last night" is TODAY's record only: if today has none, `hrv_low`, `rhr_up` and `short_sleep` are unknown (never filled from yesterday, which is the night before last), and the summary says so. Older readings appear as `last_known` (`hrv`, `restingHR`, `sleep`; last 14 days, with dates; context only, never feed the flags) next to `recorded_today` / `recorded_last_night`. `get_snapshot.wellness.steps` is steps SO FAR today; `steps_as_of` (today's wellness `updated`, local), `steps_yesterday` ({value, date}, from the same 14-day range, no extra call) and `steps_display` (`"yesterday"` before `STEPS_SWITCH_HOUR` = 12 in `src/snapshot.ts`, London time; `"today"` from then) are added (issue #38). Likewise `get_snapshot.wellness` has today's hrv, restingHR, sleepSecs and steps only, with `wellness_last_known` for context; weight alone still falls back to the most recent in 14 days (`wellness_dates.weight`). Field names are the shared table in `src/trends.ts`.

**Athlete settings** (`src/settings.ts`, issues #21 and #45): `get_snapshot.settings` is read from `GET /api/v1/athlete/{id}/sport-settings` (one extra request, cached 1 hour in `caches.default`, no KV). Each of VirtualRide, Ride and Run is matched through the entry's `types` list. Per sport it gives `ftp` (OUTDOOR), `indoor_ftp` (INDOOR / Zwift; omitted when 0 or unset), `lthr`, `max_hr`, `hr_zones`, `power_zones` (% of FTP, watts from `ftp`, plus `from_watts_indoor` / `to_watts_indoor` from `indoor_ftp`), `hr_zone_names`, `power_zone_names`, `w_prime`, `p_max`, `sweet_spot_min/max`, `threshold_pace`, `pace_units`, `types` and `updated` (local time). `resting_hr`, `weight` and `source_activity` still come from the latest non-duplicate activity (`icu_resting_hr`, `icu_weight`); every older field name and shape is unchanged (superset only). `settings.source` is `"sport-settings"` or `"activities (fallback)"`. FALLBACK: if the call fails, is empty or matches none of our sports, the settings are the old activity-derived ones (`icu_ftp`, `lthr`, `athlete_max_hr`, `icu_hr_zones`, `icu_power_zones` of the latest activity per sport) and `settings.sport_settings_unavailable` is `true`; the tool never errors because of it. Field names come from the OpenAPI `SportSettings` schema and are listed in `SPORT_SETTINGS_FIELDS` (not yet seen in a live response). ASSUMPTIONS to check with real data: zone arrays are upper bounds (zone 1 starts at 0, last power zone 999 = no limit), `sweet_spot_*` are % of FTP, `threshold_pace` is m/s.

**Form bands** (`src/form.ts`): form zones are `transition` (> +20), `fresh` (+5 to +20), `grey` (−10 to +5), `optimal` (−30 to −10), `high_risk` (< −30); edges: +20 is fresh, +5 is fresh, −10 is grey, −30 is optimal. `FORM_BAND_MODE` in `wrangler.toml` `[vars]` picks the reading: `"percent"` (default, form as % of CTL) or `"absolute"` (CTL − ATL in points). To switch, change the var and redeploy (`npx wrangler deploy`). CTL 30 / ATL 45 is −15 points (optimal) but −50% (high_risk). Affects `readiness.form_high_risk` and the `zone` on `get_trends` form / form_pct.

**Duplicate detection** (`src/duplicates.ts`, issue #19): `splitDuplicates` / `findDuplicates` flag an activity as a probable duplicate when it overlaps another by more than 50% of its own duration and is from HealthFit (`oauth_client_name` matches /healthfit/i), or is HR-only (`stream_types` has heartrate but no watts or latlng) while the other has power or GPS. `type` and `trainer` are never read. `get_snapshot` and `list_activities` (unless `include_duplicates: true`) leave flagged activities out; `get_snapshot` adds `possible_duplicates` and `duplicate_load_7d`. CTL/ATL/form still include duplicate load (delete the duplicate in intervals.icu). Field names are all in the `ASSUMPTIONS` table at the top of the file: source, HealthFit, power, GPS and stream fields are CONFIRMED against real records (30 Nov 2026); fallbacks (used only when `stream_types` is missing) and the time and load fields are labelled there. Reuse the same helper for later totals and session counts.

**SECURITY:** `/mcp` requires a valid OAuth token (see Authentication below). Without one it returns 401. There is no on/off flag and no unauthenticated path to the data via MCP.

Try it locally: put the GitHub values in `.dev.vars` (see `.dev.vars.example`; for local use create a second GitHub OAuth App with callback `http://localhost:8787/callback`), run `npm run dev`, then `npx @modelcontextprotocol/inspector` and connect to `http://localhost:8787/mcp` (Streamable HTTP, then use the OAuth sign-in in the Inspector).

Note: the config needs the `nodejs_compat` flag and a Durable Object binding (`MCP_OBJECT`, class `GManMCP`) with a migration; both are already in `wrangler.toml`.

## Authentication

To add the connector in Claude and for troubleshooting, see [docs/claude-connector.md](../docs/claude-connector.md).

The MCP endpoint serves personal health data, so it is locked down with OAuth, using `@cloudflare/workers-oauth-provider` (code: `src/index.ts` wiring, `src/auth.ts` login). GitHub is only used to prove who you are.

How it works:

1. Claude (claude.ai or the phone app) calls `/mcp`, gets a 401, and discovers the OAuth endpoints at `/.well-known/oauth-authorization-server`.
2. Claude registers itself automatically (`/register`, dynamic client registration), then sends you to `/authorize`.
3. `/authorize` shows an "Allow this app?" page (protected against forgery and framing), then redirects you to GitHub to sign in.
4. GitHub sends you back to `/callback`. The Worker reads your GitHub login and compares it (ignoring upper/lower case) with `ALLOWED_GITHUB_LOGIN`.
5. Match: Claude gets an access token (stored encrypted in the `OAUTH_KV` namespace). No match: a "Not authorised" page and no token is issued.
6. Every call to `/mcp` must carry a valid token. Tokens can be re-issued by signing in again.

`/health` needs no login and returns no data. Nothing else is public.

Config: `ALLOWED_GITHUB_LOGIN` is a plain var in `wrangler.toml` (`graeme-s`). The GitHub app secrets and the cookie key are Worker secrets (below). The OAuth library needs the Worker's public URL; it takes it from the request, so nothing about your workers.dev subdomain is hard-coded.

### Human checklist (one-time setup)

Replace `<subdomain>` with your workers.dev subdomain.

1. Create a GitHub OAuth App (GitHub > Settings > Developer settings > OAuth Apps > New):
   - Homepage URL: `https://g-man-coaching.<subdomain>.workers.dev`
   - Authorization callback URL: `https://g-man-coaching.<subdomain>.workers.dev/callback`
   - Then generate a client secret and keep the Client ID and secret handy.
2. ~~Create the KV namespace~~ Done: namespace `g-man-coaching-OAUTH_KV` exists and its id is in `wrangler.toml`. (To recreate it: `npx wrangler kv namespace create OAUTH_KV` and paste the new `id` into `wrangler.toml`.)
3. Set the secrets (each command prompts for the value):
   ```
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put COOKIE_ENCRYPTION_KEY    # paste the output of: openssl rand -hex 32
   ```
4. Deploy: merge to `main` (automatic deploy) or run `npm run deploy`.
5. Test with MCP Inspector: `npx @modelcontextprotocol/inspector`, transport Streamable HTTP, URL `https://g-man-coaching.<subdomain>.workers.dev/mcp`, run the OAuth sign-in. Signing in as `graeme-s` should work; any other GitHub account should see "Not authorised".

## Secrets

Never commit secrets. Store them in Cloudflare:

```
npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put COOKIE_ENCRYPTION_KEY
```

## Changing tool output

The dashboard and Claude's tool descriptions rely on the fields the tools return. `test/contract.test.ts` pins them: one list per tool (`PINNED`), checked against fixture data. CI fails if a pinned field disappears or changes type.

- Adding a field is always fine. If the dashboard will use it, add it to the tool's list too.
- Never remove or rename a field, or change its type, by accident. If it is really needed, edit the list in `contract.test.ts` on purpose AND update the dashboard (and `docs/claude-connector.md`) in the same release.
- A new tool needs its own list (the test fails until it has one).
- A failing new upstream call must not break a tool: fall back to today's output or leave the new section out with a `*_unavailable` flag.

## Deploy

Automatic: pushing to `main` with changes under `worker/` runs `.github/workflows/deploy-worker.yml` (tests, then `wrangler deploy`). It needs two GitHub repo secrets: `CLOUDFLARE_API_TOKEN` (Cloudflare token from the "Edit Cloudflare Workers" template) and `CLOUDFLARE_ACCOUNT_ID`.

Manual: `npx wrangler login` then `npm run deploy`.

Check it: `curl https://g-man-coaching.<your-subdomain>.workers.dev/health` should return `{"ok":true}`.

After every deploy the workflow runs a smoke test (`.github/scripts/smoke.mjs`): `/health` must return `{"ok":true}` and `/.well-known/oauth-authorization-server` must return JSON with a `registration_endpoint` (5 tries, 5 s apart). If it fails, the workflow runs `npx wrangler rollback --yes --message "auto-rollback: smoke test failed"` (back to the previous version) and the job fails. The URL comes from the optional repo variable `WORKER_URL` (default `https://g-man-coaching.graemeshaw.workers.dev`). Its unit tests (`node --test .github/scripts/smoke.test.mjs`) run in CI with a fake fetch; to try it by hand: `node .github/scripts/smoke.mjs <url>`.
