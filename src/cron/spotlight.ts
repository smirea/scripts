import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import { AGENT_PATHS, CODE_ROOTS } from "./backupExclusions";

const CONFIG = "/System/Volumes/Data/.Spotlight-V100/VolumeConfiguration.plist";

/**
 * Adds agent state and all code to Spotlight's privacy list (System Settings → Spotlight → Search Privacy). The list
 * is a root-owned file that TCC also guards, so this needs sudo from a terminal with Full Disk Access; cron has neither.
 */
export function spotlightExclusions(dryRun: boolean) {
  const wanted = [...AGENT_PATHS, ...CODE_ROOTS].filter((entry) => existsSync(entry));
  if (spawnSync("sudo", ["-v"], { stdio: "inherit" }).status !== 0)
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
