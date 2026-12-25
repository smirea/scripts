# Native app

- SwiftUI lives in `apps/ios/`; read its `AGENTS.md` for native development. The root `start:ios` script delegates to `apps/ios/scripts/run` and forwards launcher arguments. Agents run `bun run start:ios -t "$(agent-simulator udid)" --headless` on the worktree's own simulator.
- The SvelteKit web UI lives in `apps/web/` and the Bun API in `apps/server/`. Root `bun run dev` runs both together; `web:dev` and `server:dev` run each individually; iOS runs separately.
- The root env-manager schema declares each directory target with explicit output paths: TypeScript values at `.env.local` with readers at `apps/web/env.ts` and `apps/server/src/env.ts`, and native values at `apps/ios/Config/LocalSecrets.xcconfig` with the committed check script `apps/ios/Config/check-env.sh`. Regenerate outputs with `bun run env:generate`; never hand-edit `apps/ios/Config/LocalSecrets.xcconfig`.
- `Config/Base.xcconfig` and `Config/Info.plist` bridge `API_URL` into `AppEnvironment.apiURL`. Native settings are bundled; server credentials belong exclusively to the `apps/server` target.
- The pre-push hook runs `swift test` in `apps/ios/` when the push changes a Swift file and `apps/ios/Tests` exists. CI never runs it.
