import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const CONFIG = "/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist";
const home = homedir();
const appSupport = path.join(home, "Library/Application Support");

/** Nothing here is something to find through Spotlight: code, tool and agent state, containers, VMs, models. */
const NOT_SEARCHED = [
  "code",
  "worktrees",
  "bin",
  "include",
  "lib",
  "share",
  "n",
  "logs",
  "tmp",
  "terminals",
  "agent-tools",
  "container-files",
  "models",
  "Backups",
  "Parallels",
  "Library/Caches",
  "Library/Logs",
  "Library/Developer",
  "Library/pnpm",
  "Library/Containers/com.docker.docker",
  ...[
    "com.apple.container",
    "Docker Desktop",
    "Claude",
    "Claude-3p",
    "Codex",
    "com.openai.codex",
    "Cursor",
    "Code",
    "Code - Insiders",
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
    "LM Studio",
    "Ollama",
    "FluidIntelligence",
    "Postgres",
  ].map((name) => path.join(appSupport, name)),
].map((entry) => path.resolve(home, entry));

// Every hidden folder in home is tool or agent state; the Trash stays searchable.
function hiddenFolders() {
  return readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(".") && entry.name !== ".Trash")
    .map((entry) => path.join(home, entry.name));
}

/**
 * Adds code, tool and agent state, containers and models to Spotlight's privacy list (System Settings → Spotlight → Search Privacy). The list
 * is a root-owned file that TCC also guards, so this needs sudo from a terminal with Full Disk Access; cron has neither.
 */
export function spotlightExclusions(dryRun: boolean) {
  const wanted = [...NOT_SEARCHED.filter((entry) => existsSync(entry)), ...hiddenFolders()];
  // `sudo -v` asks for a password even under NOPASSWD (sudoers' verifypw default), so try passwordless first.
  const passwordless = spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
  if (!passwordless && spawnSync("sudo", ["-v"], { stdio: "inherit" }).status !== 0)
    throw new Error("sudo failed; rerun and enter your login password.");
  const read = sudo(["plutil", "-extract", "Exclusions", "json", "-o", "-", CONFIG]);
  if (/not permitted|permission/i.test(read.stderr))
    throw new Error(
      `macOS blocked reading ${CONFIG}. Grant Full Disk Access to this terminal app in System Settings → Privacy & Security → Full Disk Access, restart the terminal, and rerun.`,
    );
  const hasList = read.status === 0;
  if (!hasList && !/No value at that key path/.test(read.stderr))
    throw new Error(`Could not read ${CONFIG}:\n${read.stderr}`);
  const current = new Set<string>(hasList ? JSON.parse(read.stdout) : []);
  const missing = wanted.filter((entry) => !current.has(entry));
  for (const entry of missing) console.log(`${dryRun ? "would exclude" : "excluding"} ${entry}`);
  if (!missing.length) {
    console.log(`All ${wanted.length} folders are already in Spotlight's privacy list.`);
    return;
  }
  if (dryRun) return;

  const backup = `${CONFIG}.${new Date().toISOString().replaceAll(":", "-")}.bak`;
  mustSudo(["cp", "-p", CONFIG, backup]);
  if (!hasList) mustSudo(["plutil", "-insert", "Exclusions", "-array", CONFIG]);
  for (const entry of missing)
    mustSudo(["plutil", "-insert", "Exclusions", "-string", entry, "-append", CONFIG]);
  // mds only reads the privacy list at startup; launchd relaunches it.
  mustSudo(["killall", "mds"]);
  console.log(
    `Added ${missing.length} folders to Spotlight's privacy list (backup: ${backup}). Check System Settings → Spotlight → Search Privacy.`,
  );
}

function sudo(cmd: string[]) {
  const result = spawnSync("sudo", ["-n", ...cmd], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function mustSudo(cmd: string[]) {
  const result = sudo(cmd);
  if (result.status !== 0)
    throw new Error(`\`sudo ${cmd.join(" ")}\` failed (exit ${result.status}):\n${result.stderr}`);
}
