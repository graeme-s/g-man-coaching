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
