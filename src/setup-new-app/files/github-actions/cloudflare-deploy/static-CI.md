## Deploys

After checks pass on a push to the default branch, the deploy job builds the package and static demo, then uploads `apps/web/build` to `https://__DOMAIN__`. Run `bun run secrets:github` to sync `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from env-manager `prod`.
