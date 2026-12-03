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

The full tool reference (every tool's description, read-only or write, group, tier and parameters, plus the glossary Claude receives) is in [`tools.md`](tools.md). It is generated from the code, so it is always what Claude actually sees; do not copy it into other documents.

In short: the read tools return data from intervals.icu and change nothing. The only exceptions are the optional write tools, which do not exist unless the owner switches a group on (see "Write tools" below).

Every response has `as_of` (Europe/London time with offset, e.g. `2026-11-30T21:40:00+00:00`, `+01:00` in summer). Empty fields are left out rather than shown as null. Activity times are local. `get_snapshot` also has `last_activity_sync` and `last_wellness_sync`; `sync_source` says which intervals.icu field each came from, and "proxy" means it is only the newest record's time, not a real sync time.

### Write tools (all five groups are on)

Claude can change data in intervals.icu only through the write tools. They are **not registered at all** unless their group is listed in `WRITE_GROUPS` in `worker/wrangler.toml`. Production has all five groups on (`WRITE_GROUPS = "thresholds,calendar,notes,wellness,plan"`); with the setting empty, Claude could not write anything.

| Group | Tools | Tier |
| --- | --- | --- |
| `thresholds` | `update_threshold_settings` | `confirm` |
| `calendar` | `add_calendar_event` | `tell` |
| `notes` | `add_activity_note`, `set_activity_feedback` | `tell` |
| `plan` | `write_week_plan` | `confirm` (first write of each week) |
| `plan` | `update_planned_session`, `remove_planned_session` | `tell` |
| `wellness` | `set_wellness_notes` | `tell` |
| any group | `undo_last_write` (listed when at least one group is on) | `confirm` |

**All five groups are on**, including `wellness` (scale calibrated 2 Dec 2026) and `plan` (device test done 2 Dec 2026). What each write tool does, its arguments and its exact wording are in [`tools.md`](tools.md).

- **Tiers.** `confirm`: Claude calls the tool with `dry_run: true`, shows you the before and after values, and writes only after you say yes. `tell`: Claude writes, then tells you what it wrote and whether it can be undone.
- **`dry_run` defaults to true** on every write tool. A dry run does all the reads and checks and shows exactly what would be sent, but sends nothing and saves nothing.
- **Plan group check.** The `plan` group is on. The device test showed that only a session WITH steps reaches Zwift and Garmin (done 2 Dec 2026). Still to do: one supervised stepped session on a free day (check `structured: true`, no `push_errors`, it appears on both devices), then a move, then undo twice.
- **Undo.** `undo_last_write` puts back the previous values of the most recent write (kept for about 30 days; it refuses if you changed the same values again since). It says "already gone" for a calendar entry only when intervals.icu answers that the event does not exist. Each real write saves one small record in the undo log, a Cloudflare Durable Object (strongly consistent, so an undo straight after a write always finds it; "No recent write to undo" means there really is nothing in the last 30 days). A write that would change nothing is not sent, is not logged and comes back as `no_change: true`, so it never adds an undo step. Activity notes cannot be undone.
- **Scales confirmed 2 Dec 2026.** Activity feedback: RPE 1 to 10, feel as a word (`strong` ... `weak`, stored 1 to 5, low is good). Wellness: every field is stored 1 to 4 and 1 is always the best option; the table is in one place, `worker/src/wellnessscale.ts`.
- **Guard rails in code.** All writes go through one function that allows only listed endpoints and fields (for thresholds: `ftp`, `indoor_ftp`, `lthr`, `max_hr` on a single sport) and refuses a ban list (deleting activities, range deletes of events, bulk-delete, creating or deleting sport settings, `mark-done`, `apply-plan`, wellness device fields).
- **To switch a group on or off:** change the comma list `WRITE_GROUPS` in `worker/wrangler.toml` (for example `"thresholds,calendar"`) in a PR the owner approves.
- **claude.ai permission setting.** In claude.ai, open the connector's tool permissions and set the write tools that change thresholds and the plan to **Ask**, so claude.ai also asks before each call. Tools in the `tell` tier (calendar, notes, wellness) can be set to Always allow.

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
