# Cloudflare

- Production is a Cloudflare Worker at `https://__DOMAIN__`, configured in `wrangler.jsonc`. CI deploys every green push to the default branch, and `bun run deploy` deploys from this Mac with env-manager `prod`'s credentials.
- `apps/server/src/api.ts` is the API both runtimes share: `apps/server/src/index.ts` serves it with Bun locally, and `apps/server/src/worker.ts` on Cloudflare. Keep Bun and Node APIs out of `api.ts`.
- The Worker reads `APP_ENV=production` from `wrangler.jsonc`'s `vars`. A Worker secret goes in env-manager `prod`, in a `# env-manager sync.cloudflare: NAME` line in `.env`, and under `secrets.required` in `wrangler.jsonc`, then `env-manager sync cloudflare prod` sets it. A deploy credential goes in `.env`'s `targets: none` section and its `sync.github` list, then `bun run secrets:github` pushes it to the repository.
