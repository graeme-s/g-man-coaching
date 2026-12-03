# g-man-coaching

[![CI](https://github.com/graeme-s/g-man-coaching/actions/workflows/ci.yml/badge.svg)](https://github.com/graeme-s/g-man-coaching/actions/workflows/ci.yml)

Gives a coach (Claude) and the athlete the same view of training data from [intervals.icu](https://intervals.icu): fitness and form, wellness (weight, HRV, resting heart rate, sleep), activities, trends, weekly summaries and power curves.

(Replaced a Val Town backend in Nov 2026.)

## How it fits together

```
intervals.icu  ->  Cloudflare Worker "g-man-coaching"  ->  MCP connector "G Man Coaching"  ->  Claude (phone and web chat)
                                                                                            ->  private claude.ai dashboard
```

- **intervals.icu** holds the data. Nothing is copied into a database.
- **The Worker** (code in `worker/`) holds the intervals.icu API key, fetches only what is asked for, and does the sums (trends, readiness, duplicates).
- **The connector** is the Worker's `/mcp` address. It is protected by sign-in (OAuth with a GitHub login that only the owner can use), so nobody can read the data without signing in. There are no open data web addresses. The old GitHub Pages page has been retired and its files (`index.html`, `favicon/`) have been removed from the repository.
- **Claude** uses the connector in chat on the phone or the web, and the owner's private claude.ai dashboard reads the same connector, so both show the same numbers.

## What Claude can ask for (the tools)

- `get_snapshot`: today's fitness, wellness, readiness for hard sessions, and the last 14 days of activities.
- `get_activity`: one activity in detail (or the latest).
- `get_activity_window`: stats for part of one ride, by time or distance.
- `list_activities`: activities over the last few days, optionally of one type.
- `get_trends`: which way weight, HRV, resting heart rate, sleep, fitness and other measures are heading.
- `get_weekly_summary`: sessions, hours, load and time in zone for each week.
- `get_power_curve`: best power for chosen durations over chosen periods.

All tools only read data; nothing is ever written back to intervals.icu.

## Where secrets live

Secrets are kept in two places and never in this repository:

- **Cloudflare Worker secrets**: the intervals.icu API key, the GitHub sign-in credentials and the cookie key.
- **GitHub repository secrets**: the Cloudflare token and account ID that let GitHub deploy the Worker.

## How changes reach production

The `main` branch is production, so nothing is committed to it directly.

1. **Branch** - make your change on a new branch, not on `main`.
2. **Pull request** - push the branch and open a pull request into `main`.
3. **Green `test` check** - GitHub automatically runs the `test` check (type-check and tests for the Worker, plus the tests for the smoke script). The pull request can only be merged once it shows green.
4. **Merge** - merge the pull request.
5. **Auto-deploy** - once the `test` check has passed on `main`, a `deploy` job in the same workflow (`.github/workflows/ci.yml`) deploys the Worker to Cloudflare if the change touched `worker/`. Deploys run one at a time, in order. It notes the live version first and, if the smoke test fails, rolls back to exactly that version. No manual step.

## More detail

- [worker/README.md](worker/README.md): how the Worker works, sign-in set-up, deployment and local development.
- [docs/claude-connector.md](docs/claude-connector.md): adding the connector to Claude and fixing problems.
- [docs/coach-spec.md](docs/coach-spec.md): what the coach needs from the data.
