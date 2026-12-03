# Dashboard

The source of the training dashboard. The live dashboard is a claude.ai artifact; these files are its source:

- `index.html` is the page (its first script holds the data loaders).
- `datasets.json` says which connector tool each dataset comes from, with its arguments.

Changing the page does not update the artifact. After a Worker change is deployed, publish the changed files to the artifact by hand.

`worker/test/dashboardcontract.test.ts` runs every loader against a recording stand-in and fails if a loader reads a field that `worker/test/contractpins.ts` does not pin for that tool. So if the Worker stops giving a field the dashboard reads, or the dashboard starts reading an unpinned field, CI fails.
