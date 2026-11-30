# Legacy Val Town backend (reference only)

`bigg.ts` is the original Val Town val that served data to `index.html` at
`https://bigg--95f23416724511f1b4ca1607ee4eb77e.web.val.run`. It is kept here as the
reference for porting to the Cloudflare Worker in `worker/`. It is **not** deployed from this repo.

## Environment variables (values live in Val Town / Cloudflare, never in this repo)
- `INTERVALS_API_KEY`: intervals.icu API key (sent as HTTP Basic auth, username `API_KEY`)
- `INTERVALS_ATHLETE_ID`: intervals.icu athlete id

## intervals.icu endpoints used
- `GET /api/v1/athlete/{id}/wellness/{today}`: today's wellness record
- `GET /api/v1/athlete/{id}/wellness?oldest={today-14d}&newest={today}`: last 14 days (latest CTL/ATL/ramp, fallback weight)
- `GET /api/v1/athlete/{id}/activities?oldest={today-14d}&newest={today}`: last 14 days of activities

## Modes
- `?mode=snapshot`: `{ date, wellness, fitness, recentActivities }` (see code for field mapping)
- `?mode=latest`: first element of the 14-day activities list, raw intervals.icu object
- anything else: `400 { error }`

## Shutdown
Val Town is shutting down (announced by email). Date: _TBC, add from the email_.
