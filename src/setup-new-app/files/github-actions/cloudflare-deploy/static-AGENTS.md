# Cloudflare

- CI deploys the static demo in `apps/web/build` to `https://__DOMAIN__` after checks pass on the default branch. Use `bun run deploy` for a manual deploy.
- Keep deploy credentials in env-manager `prod` under `targets: none`. `bun run secrets:github` sends only the keys in the schema's GitHub sync list.
