import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { gitEnvironment } from "../utils/worktreeCache";
import { run } from "../utils/shell";

const home = homedir();
const appSupport = path.join(home, "Library/Application Support");

/**
 * Time Machine keeps data that cannot be recreated (agent history and settings included) and skips what a download,
 * install or rebuild brings back. Most of these are also rewritten constantly, which bloats every hourly backup.
 */
const RECREATABLE = [
  "Library/Caches",
  "Library/pnpm",
  "Library/Developer/CoreSimulator",
  "Library/Developer/Xcode/DerivedData",
  "Library/Developer/XcodeBuildMCP",
  "Library/Containers/com.docker.docker",
  ...[
    "com.apple.container",
    "Claude/vm_bundles",
    "Claude/claude-code",
    "Claude/claude-code-vm",
    "Cursor/snapshots",
    "Buzz",
    "FluidIntelligence/Models",
  ].map((name) => path.join(appSupport, name)),
  ".cache",
  ".npm",
  ".bun/install/cache",
  ".cargo/registry",
  ".local/pipx",
  ".tart",
  ".ollama/models",
  ".u2net",
  "models",
  ".codex/packages",
  ".cursor/extensions",
  ".antigravity/extensions",
  ".gemini/antigravity-cli/bin",
  ".grok/downloads",
  ".grok/runtime",
  ".grok/marketplace-cache",
  ".grokbot/onepassword-cli",
  ".buzz/models",
  ".pinchtab/bin",
  ".omlx-proxy/cache",
  ".mlx-serve",
  ".t3/bin",
  ".t3/caches",
  ".t3/runtime",
  ".t3/tools",
].map((entry) => path.resolve(home, entry));

// Chromium and Electron cache folders, found in every app's Application Support folder and its Partitions.
const APP_CACHES = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GrShaderCache",
  "ShaderCache",
  "CachedData",
  "CachedExtensionVSIXs",
  "component_crx_cache",
  "Crashpad",
]);

const BUILD_ROOTS = ["code", "worktrees", ".t3/worktrees", ".t3/scratch", ".cursor/worktrees"].map(
  (name) => path.join(home, name),
);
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
export const EXCLUDE_XATTR = "com.apple.metadata:com_apple_backup_excludeItem";
// The binary plist string "com.apple.backupd": the exact value `tmutil addexclusion` writes.
export const EXCLUDE_VALUE =
  "62706c69737430305f1011636f6d2e6170706c652e6261636b75706408000000000000010100000000000000010000000000000000000000000000001c";

/**
 * Keeps recreatable data out of Time Machine. The exclusion is an xattr on the folder itself (what
 * `tmutil addexclusion` without -p sets), so a reinstalled node_modules or a rebuilt dist loses it; running nightly tags
 * the new ones.
 */
export function backupExclusions(dryRun: boolean): string[] {
  const candidates = [
    ...RECREATABLE.filter((entry) => existsSync(entry)),
    ...appCaches(),
    ...buildOutput(),
  ];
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
  for (const root of BUILD_ROOTS) if (existsSync(root)) walk(root);
  return found;
}

function appCaches(): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (APP_CACHES.has(entry.name)) found.push(full);
      else if (depth < 3) walk(full, depth + 1);
    }
  };
  walk(appSupport, 0);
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
