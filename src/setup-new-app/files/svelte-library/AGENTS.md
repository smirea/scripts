# Svelte library

- Use Bun from the root. `packages/` owns the published Svelte 5 components. `apps/web` is a private, prerendered SvelteKit demo. Import the package by name so the demo tests the same exports as consumers.
- Run `bun run dev` to watch the library and serve the demo. `bun run build` builds both. Keep generated `dist` and `build` out of Git.
- Keep Svelte a peer dependency. Publish the packaged components, JavaScript, and declarations. Keep demo dependencies out of the package.
- Keep harmless environment defaults and directory targets in the root `.env`. Edit local values in the root `.env.local`, then run `bun run env:generate`. Commit the generated reader unchanged. CI reads the same defaults from its workflow. Never expose deploy credentials to the website.
