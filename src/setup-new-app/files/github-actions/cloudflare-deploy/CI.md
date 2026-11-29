## Deploys

The `deploy` job runs on pushes to the default branch after every check passes. It builds the UI, then `wrangler deploy` uploads the Worker in `apps/server/src/worker.ts` with the UI build as its static assets to `https://__DOMAIN__`. Only `/api/*` reaches the Worker. Every other path is served from the assets, with `index.html` for client routes. Deploys share one concurrency group and never cancel each other.

The job reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from repository secrets, which `bun run secrets:github` pushes from env-manager `prod`. A missing secret fails the first step.
