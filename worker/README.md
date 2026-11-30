# g-man-coaching Worker

Cloudflare Worker (name: `g-man-coaching`) that will hold the intervals.icu API key and serve data to the page and to Claude. Provides `GET /health`, CORS, and the data endpoint `GET /?mode=snapshot` / `GET /?mode=latest` (same output as the old Val Town val).

## Local development

```
cd worker
npm install
cp .dev.vars.example .dev.vars   # then put your real values in .dev.vars (git-ignored)
npm run dev                      # http://localhost:8787/health
npm test                         # run the tests
```

## MCP server (`/mcp`)

Streamable HTTP MCP endpoint built with the Cloudflare Agents SDK (`McpAgent`, code in `src/mcp.ts`, tools in `src/tools.ts`). Read-only tools; each returns `structuredContent` (with an `outputSchema`) plus the same JSON as text:

- `get_snapshot`: today's fitness (CTL/ATL/rampRate), wellness and last 14 days of activities.
- `get_latest_activity`: `{ activity }`, the newest activity in the last 14 days (raw intervals.icu record), or `null`.
- `list_activities({ days })`: activities for the last `days` days (default 14, max 90).

**SECURITY: `/mcp` is OFF by default.** It serves personal health data and has no login yet. The Worker returns 404 for `/mcp` unless the env var `MCP_ENABLED` is exactly `"true"`. It is deliberately NOT set in `wrangler.toml`. Issue #9 adds GitHub OAuth and will then enable it. Until then, only turn it on locally: put `MCP_ENABLED=true` in `.dev.vars` (git-ignored). Never enable it on the deployed Worker without auth.

Try it locally: set `MCP_ENABLED=true` in `.dev.vars`, run `npm run dev`, then `npx @modelcontextprotocol/inspector` and connect to `http://localhost:8787/mcp` (Streamable HTTP).

Note: the config needs the `nodejs_compat` flag and a Durable Object binding (`MCP_OBJECT`, class `GManMCP`) with a migration; both are already in `wrangler.toml`.

## Secrets

Never commit secrets. Store them in Cloudflare:

```
npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
```

## Deploy

Automatic: pushing to `main` with changes under `worker/` runs `.github/workflows/deploy-worker.yml` (tests, then `wrangler deploy`). It needs two GitHub repo secrets: `CLOUDFLARE_API_TOKEN` (Cloudflare token from the "Edit Cloudflare Workers" template) and `CLOUDFLARE_ACCOUNT_ID`.

Manual: `npx wrangler login` then `npm run deploy`.

Check it: `curl https://g-man-coaching.<your-subdomain>.workers.dev/health` should return `{"ok":true}`.

## CORS

Allowed origins: `https://graeme-s.github.io` and `http://localhost:<any port>`. Edit `src/index.ts` to change.
