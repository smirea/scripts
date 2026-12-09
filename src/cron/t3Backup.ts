import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { run } from "../utils/shell";
import { EXCLUDE_XATTR, EXCLUDE_VALUE } from "./backupExclusions";
import { freeBytes, human } from "./steps";

const USERDATA = path.join(homedir(), ".t3/userdata");
const LIVE_DB = path.join(USERDATA, "statev2.sqlite");
const LIVE_FILES = ["", "-wal", "-shm"].map((suffix) => `${LIVE_DB}${suffix}`);
export const T3_BACKUP = path.join(homedir(), ".t3/backups/statev2.sqlite.zst");
const STALE_MS = 2 * 24 * 60 * 60_000;

/**
 * Snapshots T3 Code's conversation database for Time Machine. Copying the live file is unsafe (the DB and its WAL are
 * read at different moments while the server writes) and wasteful (it changes constantly, so every hourly backup
 * copies all of it). `VACUUM INTO` reads one consistent transaction without blocking the server; the live files are
 * excluded only while a snapshot under two days old exists, so a failing snapshot falls back to backing them up.
 * Restore with T3 Code quit: `zstd -d ~/.t3/backups/statev2.sqlite.zst -o ~/.t3/userdata/statev2.sqlite`, after
 * deleting the old statev2.sqlite, -wal and -shm.
 */
export function backupT3Conversations(dryRun: boolean): string[] {
  if (!existsSync(LIVE_DB)) return [`no T3 Code database at ${LIVE_DB}`];
  if (!Bun.which("zstd")) throw new Error("`zstd` is not on PATH; run `brew install zstd`.");
  const dbBytes = statSync(LIVE_DB).size;
  if (dryRun) return [`would snapshot ${LIVE_DB} (${human(dbBytes)}) to ${T3_BACKUP}`];

  const report: string[] = [];
  try {
    if (freeBytes() < dbBytes * 2)
      throw new Error(`only ${human(freeBytes())} free for a ${human(dbBytes)} snapshot`);
    report.push(snapshot());
  } catch (error) {
    report.push(`FAILED to snapshot: ${(error as Error).message}`);
  }
  report.push(tagLiveFiles());
  if (report[0]!.startsWith("FAILED")) throw new Error(report.join("\n"));
  return report;
}

function snapshot() {
  mkdirSync(path.dirname(T3_BACKUP), { recursive: true });
  const raw = `${T3_BACKUP}.tmp.sqlite`;
  const packed = `${T3_BACKUP}.tmp`;
  rmSync(raw, { force: true });
  try {
    const db = new Database(LIVE_DB, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 30000");
      db.run("VACUUM INTO ?", [raw]);
    } finally {
      db.close();
    }
    const copy = new Database(raw, { readonly: true });
    try {
      const { quick_check } = copy.query("PRAGMA quick_check").get() as { quick_check: string };
      if (quick_check !== "ok") throw new Error(`the snapshot failed quick_check: ${quick_check}`);
    } finally {
      copy.close();
    }
    run(["zstd", "-q", "-f", "-T0", "-3", raw, "-o", packed]);
    renameSync(packed, T3_BACKUP);
  } finally {
    rmSync(raw, { force: true });
    rmSync(packed, { force: true });
  }
  return `snapshotted ${LIVE_DB} to ${T3_BACKUP} (${human(statSync(T3_BACKUP).size)})`;
}

function tagLiveFiles() {
  const fresh = existsSync(T3_BACKUP) && Date.now() - statSync(T3_BACKUP).mtimeMs < STALE_MS;
  const files = LIVE_FILES.filter((file) => existsSync(file));
  if (fresh) run(["xattr", "-wx", EXCLUDE_XATTR, EXCLUDE_VALUE, ...files]);
  else for (const file of files) run(["xattr", "-d", EXCLUDE_XATTR, file], { allowFail: true });
  return fresh
    ? "live statev2.sqlite files are excluded from Time Machine; the snapshot covers them"
    : "no snapshot under two days old: Time Machine backs up the live statev2.sqlite files instead";
}
