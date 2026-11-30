# g-man-coaching

[![CI](https://github.com/graeme-s/g-man-coaching/actions/workflows/ci.yml/badge.svg)](https://github.com/graeme-s/g-man-coaching/actions/workflows/ci.yml)

Page to display intervals.icu data for Claude

To use the data from Claude directly (including the phone app), see [docs/claude-connector.md](docs/claude-connector.md).

## How changes reach production

The `main` branch is production, so nothing is committed to it directly.

1. **Branch** - make your change on a new branch, not on `main`.
2. **Pull request** - push the branch and open a pull request into `main`.
3. **Green `test` check** - GitHub automatically runs the `test` check (type-check and tests for the Worker, plus a quick sanity check of `index.html`). The pull request can only be merged once it shows green.
4. **Merge** - merge the pull request.
5. **Auto-deploy** - if the change touched `worker/`, GitHub automatically deploys the Worker to Cloudflare. No manual step.
