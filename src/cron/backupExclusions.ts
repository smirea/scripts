import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { gitEnvironment } from "../utils/worktreeCache";
import { run } from "../utils/shell";

const home = homedir();
const appSupport = path.join(home, "Library/Application Support");

/**
 * Agent state, caches and local model servers: rewritten constantly (SSD wear, huge hourly deltas) and nothing worth
 * restoring. Code is backed up, so ~/code and ~/worktrees are scanned for build output instead of excluded whole.
 */
export const AGENT_PATHS = [
  "Library/Caches",
  "Library/pnpm",
  ...[
    "Claude",
    "Claude-3p",
    "Codex",
    "com.openai.codex",
    "Cursor",
    "Antigravity",
    "ai.opencode.desktop",
    "t3code",
    "t3code-v2",
    "t3code-backend-recovery",
    "@agent-manager",
    "Buzz",
    "xyz.block.buzz.app",
    "Grok Bot",
    "grok-bot-computer-use",
    "CuaDriver",
  ].map((name) => path.join(appSupport, name)),
  ".claude",
  ".claude-code-router",
  ".codex",
  ".codex-buzz",
  ".codexbar",
  ".cursor",
  ".cursor-tutor",
  ".gemini",
  ".grok",
  ".grokbot",
  ".antigravity",
  ".copilot",
  ".agents",
  ".agent-device",
  ".buzz",
  ".clawdbot",
  ".cua",
  ".cua-driver",
  ".mcp-auth",
  ".multica",
  ".pi",
  ".pinchtab",
  ".supermaven",
  ".vibetunnel",
  ".omlx",
  ".omlx-proxy",
  ".mlx-serve",
  ".mesh-llm",
  ".t3",
  "agent-tools",
  "terminals",
].map((entry) => path.resolve(home, entry));

export const CODE_ROOTS = ["code", "worktrees"].map((name) => path.join(home, name));
const ALWAYS_BUILD = new Set(["node_modules"]);
// Only excluded when git ignores them, since a repo may keep sources in a folder with one of these names.
const IGNORED_BUILD = new Set([
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  "DerivedData",
  "Pods",
  ".build",
  ".cache",
  ".expo",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".turbo",
  ".vite",
  ".wrangler",
]);
const EXCLUDE_XATTR = "com.apple.metadata:com_apple_backup_excludeItem";
// The binary plist string "com.apple.backupd": the exact value `tmutil addexclusion` writes.
const EXCLUDE_VALUE =
  "62706c69737430305f1011636f6d2e6170706c652e6261636b75706408000000000000010100000000000000010000000000000000000000000000001c";

/**
 * Keeps agent state and build output out of Time Machine. The exclusion is an xattr on the folder itself (what
 * `tmutil addexclusion` without -p sets), so a reinstalled node_modules or a rebuilt dist loses it; running nightly tags
 * the new ones.
 */
export function backupExclusions(dryRun: boolean): string[] {
  const candidates = [...AGENT_PATHS.filter((entry) => existsSync(entry)), ...buildOutput()];
  const missing = candidates.filter((entry) => !isExcluded(entry));
  if (!missing.length) return [`all ${candidates.length} folders are already excluded`];
  // Written directly: tmutil takes ~10s per path while backupd talks to a network destination, even batched.
  if (!dryRun) run(["xattr", "-wx", EXCLUDE_XATTR, EXCLUDE_VALUE, ...missing]);
  return [
    ...missing.map((entry) => `${dryRun ? "would exclude" : "excluded"} ${entry}`),
    `${dryRun ? "would exclude" : "excluded"} ${missing.length} of ${candidates.length} folders from Time Machine`,
  ];
}

function buildOutput(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (ALWAYS_BUILD.has(entry.name) || (IGNORED_BUILD.has(entry.name) && isGitIgnored(full)))
        found.push(full);
      else if (!entry.name.startsWith(".")) walk(full);
    }
  };
  for (const root of CODE_ROOTS) if (existsSync(root)) walk(root);
  return found;
}

function isGitIgnored(dir: string) {
  return (
    spawnSync(
      "git",
      ["-C", path.dirname(dir), "check-ignore", "-q", "--", `${path.basename(dir)}/`],
      { env: gitEnvironment() },
    ).status === 0
  );
}

function isExcluded(entry: string) {
  return spawnSync("xattr", ["-p", EXCLUDE_XATTR, entry], { stdio: "ignore" }).status === 0;
}
