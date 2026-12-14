# scripts

Small personal CLI helpers.

## Setup

Run the setup script to create command wrappers in `~/bin`:

```sh
bun src/setup.ts
```

Each wrapper calls `src/run.ts`, which loads this repo's `.env` and `.env.local` before forwarding args, stdin, stdout, stderr, and the caller's current working directory to the real script.

## Checks

- `bun run lint` fixes lint findings (oxlint, `.oxlintrc.json`) and formats (oxfmt, `.oxfmtrc.json`); `bun run lint:ci` only checks. `bun run typecheck` runs `bun check` over the repo, including `cloudflare-workers/email-save`, whose dependencies `bun run worktree:setup` installs. `bun run test` runs the `bun test` suite.
- The pre-commit hook (`lefthook.yml`) first runs `agent-t3-worktree check --heal`, then in parallel: oxlint `--fix` and oxfmt on the staged files (restaged), the type check, and the whole suite. The type check and tests run only when a staged file matches their `glob`. The test job unsets git's hook variables first, so a test that runs git in a temp directory never acts on this repository. It takes about 2 seconds.
- CI (`.github/workflows/ci.yml`) runs `lint:ci`, `typecheck` and `test` as parallel jobs on every pull request and push to `master`. `deploy-email-save.yml` deploys the email Worker by hand.
- `.oxlintrc.json` runs Oxlint's correctness rules across `typescript`, `unicorn`, and `oxc`, with nested config loading so `src/setup-new-app/files/.oxlintrc.json` lints scaffold templates directly. `.oxfmtrc.json` uses default agent-friendly formatting (with `"svelte": true` for templates); generated apps omit `oxfmt`.

## Scripts

- `setup-new-app` (`src/setup-new-app/index.ts`): scaffold a new app or repository under `~/code` from shared templates in `src/setup-new-app/files/` (`node`, `client-server`, `monorepo-swift`, `swift`, `empty`, `chrome-extension`). Web and extension templates use Svelte 5; `client-server` and `monorepo-swift` wire Bun workspaces, `env-manager` targets, and `mpm` (`mac-project-manager`) aliases; every stack except `empty` gets parallel GitHub Actions CI, `lefthook`, `oxlint`, `bun check`, and `agent-t3-worktree`/`agent-simulator` hooks. `--github-actions npm-publish|testflight|cloudflare-deploy` adds release workflows and sets up their accounts as far as APIs allow: npm trusted publishing, App Store Connect bundle id and internal TestFlight group, Cloudflare Worker deploys, and repository secrets from env-manager's global defaults. Supports `--overwrite-existing-repo` and `--dry-run`.
- `app-store-connect` (`src/app-store-connect.ts`): list App Store Connect apps and builds, and prepare an app's bundle id and internal TestFlight group with the team API key.

- `airbnb` (`airbnb.ts`): read reservations and wishlists as Markdown. Pass a confirmation code or wishlist ID for details; use `--refresh-session` to save credentials from signed-in Chrome via Browser Gate.
- `gai` (`src/git-commit-ai.ts`): generate a conventional commit message from staged changes using Gemini, then commit as the current git user while appending a `Co-Authored-By` trailer for the configured AI identity. Supports `--who` for reading the effective trailer identity and setting `AI_COMITTER_NAME` via `env-manager global set`. Also available as `git ai-cim` after running setup (via the `git-ai-cim` wrapper).
- `git-invite-ai-to-repos` (`src/git-invite-ai-to-repos.ts`): invite the configured AI GitHub account to owner repositories created in the past year, or specific repositories via `--repos`, then accept those invitations and set every repository the AI account collaborates on to ignore all notifications, using GitHub CLI's stored multi-account auth.
- `git-worktree` / `wt` (`src/git-worktree.ts`): manage git worktrees with `add`, `list`, `remove`, `cd`, `merge` (aliases: `ls`, `rm`). `rm` always uses `git worktree remove --force`. `merge` can select a worktree branch interactively and merge it into the current branch, then optionally remove the merged branch/worktree (default yes). Worktrees live under `~/worktrees/<repo>__<branch>`; `add` runs `bun install`.
- `iphone-deploy` (`src/iphone-deploy.ts`): build Release apps and install them on a paired iPhone with `push <apps..>`, or upload an install link with `link <apps..>`. Runs `bun run env:ios` before building when the app directory or repository root defines it, after generating the selected env-manager environment. Generated env-manager values are restored even if preparation or building fails.
- `convex-manage` (`src/convex-manage.ts`): manage local self-hosted Convex deployments. `convex-manage create -n <name>` creates an isolated Docker Compose deployment under `~/code/convex-deployments/<name>` by default, prints the app env vars, and registers macOS boot start unless `--no-boot` is passed. `convex-manage restart <id>`, `convex-manage dashboard <id>`, and `convex-manage delete <id>` accept either a standard deployment folder name or a full deployment path.
- `email-inbox` (`src/email-inbox.ts`): with no command, show each inbox's total emails and latest email date/time followed by help. List saved emails, read parsed text or HTML bodies (`read` without an id reads the latest email), and print or save the original `.eml` files from the email-save Worker. All commands accept `-i`/`--inbox email-save|spam`; the flag overrides `EMAIL_INBOX`, which defaults to `email-save` when unset.
- `google-maps` (`src/google-maps.ts`): run Google Places text search and details lookups as JSON. Requires `GOOGLE_MAPS_API_KEY`. Examples: `google-maps search "beginner surf lessons Ericeira Portugal"` and `google-maps details "school name" --near "Ericeira Portugal" --type school --reviews`.
- `macrofactor` (`src/macrofactor.ts`): export MacroFactor nutrition from the local macOS app Firestore cache. By default `--app auto` opens MacroFactor when the cache is stale or requested Food Log documents are missing, warms the requested dates, then quits the app if the script started it. Use `--app open` to force refresh or `--app none` to read only the existing cache. Cache refresh requires macOS Accessibility access. Supports `--days`, `--start`, `--end`, `--limit`, `--format=json|table|csv|csv:full`, `--output`, `--pretty`, and `--full` (`--full` expands detailed-food nutrient columns). `--start 2026-05-01 --days 30` selects May 1–30; without `--start`, `--days` counts backward from `--end` or now. An explicit start and end override `--days`.
- `voice-memo-parse` (`src/voice-memo-parse.ts`): opens Voice Memos, waits for sync, exports new recordings from a folder (default `Captain's Log`) into `~/Documents/voice-memos/captains-log` as audio + markdown pairs using `YYYY-MM-DD_HH-MM` naming, uses embedded transcripts with Gemini fallback when needed, and regenerates `_overview.md` with Gemini-powered highlights for each memo (`# [date] [location] ([audio]/[md])`). Highlights default to Gemini 3 Flash and automatically fall back to `gemini-2.5-flash` if unavailable. Supports `--setup-permissions` to check permission status, open relevant System Settings pages, and print exact manual steps for anything macOS cannot auto-prompt.
- `whoop-pull` (`src/whoop.ts`): print one row per day of WHOOP strain, recovery, sleep and workouts as a table, CSV or JSON (`--format`; defaults to the last 7 days, configurable via CLI). If `WHOOP_REFRESH_TOKEN` is missing, it opens the WHOOP auth URL in your default browser, supports manual `--auth-code` exchange, and can persist `--token` / rotated refresh tokens into `.env.local`. `--app-token` saves a 24-hour token from a browser sign-in for the WHOOP app's own API (6-second heart rate, raw strain): `--app-get <path>` reads it, and `garmin strain-compare` uses it to compare WHOOP's strain with the heart-rate model on both bands. Raw responses are kept per UTC day in the git-ignored `data/whoop/`; a day pulled two days after it ended is never pulled again, and `--refresh` replaces stored days.
- `garmin` (`src/garmin.ts`): pull Garmin Connect data (daily rows, intraday series, activity and wellness FIT files, heart-rate zones, fitness age) and compare WHOOP-style strain with WHOOP (`strain-compare`). Raw responses are kept per day, ISO week or activity in the git-ignored `data/garmin/`, with the same done/partial rule and `--refresh` as `whoop-pull`.
- `setup` (`src/setup.ts`): creates/refreshes wrappers for the scripts in `~/bin`.

### Google Maps location

`google-maps` uses `--near` when provided. Otherwise, on macOS it tries
CoreLocationCLI, then falls back to an approximate public-IP location.
Install the device location helper with `brew install --cask corelocationcli`
and run `CoreLocationCLI` once to approve macOS location access. Keep Wi-Fi
enabled for device location. If macOS blocks the helper, allow it in System
Settings → Privacy & Security. On permission failures, the script prints instructions and opens the Location
Services settings pane. Device lookup times out after 12 seconds;
if both location sources fail, searches continue without an explicit bias.

## Agent worktrees and simulators

T3 Code creates agent worktrees, names their branches, and runs two global scripts (`defaultProjectScripts` in `~/.t3/userdata/settings.json`): `"$HOME/bin/agent-t3-worktree" setup` on create and `"$HOME/bin/agent-t3-worktree" settle` on settle. T3 owns automatic worktree removal. Configure it in Settings → Worktrees → Cleanup. A merge settles a thread only when auto-settle on merge is enabled.

- `agent-t3-worktree setup` runs `bun install --frozen-lockfile`, gives the worktree its own 10-port block (every `*PORT` default in the root `.env` and each localhost `*_URL` on one of them, at main + 10000 + (n - 1) \* 1000), writes it to `.env.override` (env-manager targets) or `.env.local` (single-project or no env-manager), runs `env-manager gen --local`, then the repo's `worktree:setup` package script. It records what it created in the worktree's git dir.
- `agent-t3-worktree check [--heal]` fails when that record is missing or a created file, `node_modules`, or the lockfile changed; `--heal` reruns setup. A global Claude Code `SessionStart` hook and each repo's pre-commit run it. A hand-made worktree that setup never ran in passes.
- `agent-t3-worktree settle` stops the worktree's servers and simulators, removes ignored `DerivedData` and `.build` caches when no T3 run or open file uses them, and runs `gc` on its repository.
- `agent-t3-worktree gc [--repo <path>] [--dry-run] [--local-only]` checks settled worktree branches across registered projects. Local branches need T3’s Git marker and a tip contained in the live origin default branch or in a matching merged PR. A cherry-pick alone does not qualify. Checked-out branches, active threads and open PRs are protected. If origin or GitHub cannot be checked, cleanup skips the repository.
- Regular GC also removes origin branches at the exact head of a matching merged PR and runs simulator cleanup. `--local-only` skips both. Nightly `cron cleanup --step "t3 branches"` retries local cleanup because integration or T3 checkout removal can happen after settlement. Preview either command with `--dry-run`.
- `agent-t3-worktree teardown <path|branch> [--force [--delete-branch]]` explicitly removes one worktree after a merged PR and updates the default branch. `--force` skips the merged check but keeps the branch unless `--delete-branch`.
- `agent-simulator udid [n]` creates and claims the worktree's simulator (named after its directory, the newest iPhone Pro on the newest iOS runtime); `wait [udid]` holds a boot while CPU is above 70% or 4 simulators are booted (`AGENT_SIMULATOR_MAX_BOOTED`), exiting 3 after 3 minutes; `stop`, `remove <worktree>`, `gc`, and `status` do the rest. A claim decides ownership; a name match counts only for unclaimed simulators, and a name another live worktree holds gets a suffix. `gc` deletes a simulator only when it was made for a worktree that is gone and it is shut down and unused; a stock simulator a removed worktree claimed only loses the claim. Idle shutdown skips simulators agent-device drove in the last 15 minutes. Driving the simulator is T3's `device_open`.
