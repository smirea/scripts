import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

import { allocated, freeBytes, human } from "../utils/disk";
import { DAY_MS, isPathStale, openFiles } from "../utils/worktreeCache";

export const DEFAULT_T3_USERDATA = join(homedir(), ".t3/userdata");
export const MIN_VACUUM_RECLAIM_BYTES = 100 * 1024 * 1024;
export const MIN_WAL_CHECKPOINT_BYTES = 32 * 1024 * 1024;
export const MIN_VACUUM_FREE_FLOOR_BYTES = 2 * 1024 ** 3;
const T3_LOG_LIMIT = 20 * 1024 * 1024;
const T3_LOG_KEEP = 2 * 1024 * 1024;

function isOpen(target: string, opened: string[]): boolean {
  return opened.some((path) => path === target || path.startsWith(`${target}${sep}`));
}

function pruneDirEntries(
  dir: string,
  options: {
    dryRun: boolean;
    minAgeMs: number;
    opened: string[];
    isStale: (entry: string, minAgeMs: number) => boolean;
    sizeOf: (entry: string) => number;
    filter?: (name: string) => boolean;
  },
): { count: number; bytes: number } {
  if (!existsSync(dir)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (options.filter && !options.filter(entry.name)) continue;
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || isOpen(full, options.opened)) continue;
    if (!options.isStale(full, options.minAgeMs)) continue;
    bytes += options.sizeOf(full);
    if (!options.dryRun) rmSync(full, { recursive: true, force: true });
    count += 1;
  }
  return { count, bytes };
}

export function trimOversizedFile(
  file: string,
  dryRun: boolean,
  limit = T3_LOG_LIMIT,
  keep = T3_LOG_KEEP,
): string | undefined {
  if (!existsSync(file)) return undefined;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size <= limit) return undefined;
  if (!dryRun) {
    const tail = Buffer.alloc(keep);
    const fd = openSync(file, "r");
    try {
      readSync(fd, tail, 0, keep, stat.size - keep);
    } finally {
      closeSync(fd);
    }
    writeFileSync(file, tail);
  }
  return `${dryRun ? "would trim" : "trimmed"} ${file} from ${human(stat.size)} to its last ${human(keep)}`;
}

export type T3ArtifactOptions = {
  userdataDir?: string;
  dryRun?: boolean;
  minAgeMs?: number;
  openPaths?: () => string[];
  isStale?: (entry: string, minAgeMs: number) => boolean;
  sizeOf?: (entry: string) => number;
  logLimitBytes?: number;
  logKeepBytes?: number;
};

/**
 * Prunes stale (>24h) disposable T3 Code userdata artifacts: browser screenshots, antigravity temp run dirs,
 * provider/terminal logs, and rotated top-level logs. Active unrotated top-level logs are only trimmed in place if
 * over 20 MB; settings, secrets, attachments, providers, and state databases are never removed here.
 */
export function pruneStaleT3Artifacts(options: T3ArtifactOptions = {}): string[] {
  const userdataDir = options.userdataDir ?? DEFAULT_T3_USERDATA;
  if (!existsSync(userdataDir)) return [`${userdataDir} is missing`];
  const dryRun = options.dryRun ?? false;
  const minAgeMs = options.minAgeMs ?? DAY_MS;
  const checkStale = options.isStale ?? isPathStale;
  const sizeOf = options.sizeOf ?? allocated;
  const opened = (options.openPaths ?? openFiles)();

  const lines: string[] = [];
  const shared = { dryRun, minAgeMs, opened, isStale: checkStale, sizeOf };

  const browser = pruneDirEntries(join(userdataDir, "browser-artifacts"), shared);
  if (browser.count)
    lines.push(
      `${dryRun ? "would delete" : "deleted"} ${browser.count} browser artifacts over a day old (${human(browser.bytes)})`,
    );

  const antigravityTmp = join(userdataDir, "antigravity-tmp");
  let tmpCount = 0;
  let tmpBytes = 0;
  if (existsSync(antigravityTmp)) {
    for (const entry of readdirSync(antigravityTmp, { withFileTypes: true })) {
      const full = join(antigravityTmp, entry.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink() || isOpen(full, opened)) continue;
      if (stat.isDirectory()) {
        // Each profile directory holds per-run subdirectories; check them individually so one active run doesn't pin old runs.
        const sub = pruneDirEntries(full, shared);
        tmpCount += sub.count;
        tmpBytes += sub.bytes;
        if (!dryRun && readdirSync(full).length === 0 && checkStale(full, minAgeMs)) {
          rmSync(full, { recursive: true, force: true });
        }
      } else if (checkStale(full, minAgeMs)) {
        tmpBytes += sizeOf(full);
        if (!dryRun) rmSync(full, { force: true });
        tmpCount += 1;
      }
    }
  }
  if (tmpCount)
    lines.push(
      `${dryRun ? "would delete" : "deleted"} ${tmpCount} antigravity-tmp entries over a day old (${human(tmpBytes)})`,
    );

  const logsDir = join(userdataDir, "logs");
  if (existsSync(logsDir)) {
    const providerLogs = pruneDirEntries(join(logsDir, "provider"), shared);
    const terminalLogs = pruneDirEntries(join(logsDir, "terminals"), shared);
    const rotatedLogs = pruneDirEntries(logsDir, {
      ...shared,
      filter: (name) => /\.\d+$/.test(name),
    });
    const logCount = providerLogs.count + terminalLogs.count + rotatedLogs.count;
    const logBytes = providerLogs.bytes + terminalLogs.bytes + rotatedLogs.bytes;
    if (logCount)
      lines.push(
        `${dryRun ? "would delete" : "deleted"} ${logCount} T3 log files over a day old (${human(logBytes)})`,
      );

    for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
      if (!entry.isFile() || /\.\d+$/.test(entry.name)) continue;
      const trimmed = trimOversizedFile(
        join(logsDir, entry.name),
        dryRun,
        options.logLimitBytes ?? T3_LOG_LIMIT,
        options.logKeepBytes ?? T3_LOG_KEEP,
      );
      if (trimmed) lines.push(trimmed);
    }
  }

  return lines.length
    ? lines
    : [`nothing in ${userdataDir} disposable caches/logs is over a day old`];
}

export type T3DatabaseCompactOptions = {
  dbPath?: string;
  dryRun?: boolean;
  minReclaimBytes?: number;
  minWalBytes?: number;
  minFreeFloorBytes?: number;
  freeSpace?: () => number;
  /** Other processes with any of `files` open, as "name (pid N)". */
  otherHolders?: (files: string[]) => string[];
  busyTimeoutMs?: number;
};

/** The row `PRAGMA wal_checkpoint` returns instead of throwing when readers stop it. */
export type CheckpointResult = { busy: number; log: number; checkpointed: number };

/** TRUNCATE only empties the WAL when no reader holds a snapshot in it; otherwise it reports busy and keeps every frame. */
export const checkpointBlocked = (row: CheckpointResult) =>
  row.busy !== 0 || row.checkpointed < row.log;

export function lsofHolders(files: string[]): string[] {
  const result = spawnSync("lsof", ["-F", "pc", "--", ...files], { encoding: "utf8" });
  // lsof exits 1 with no output when none of the files is open.
  if (result.status === 1 && !result.stdout && !result.stderr?.trim()) return [];
  if (result.status !== 0)
    throw new Error(
      `\`lsof -F pc -- ${files.join(" ")}\` failed (exit ${result.status}), so it is unknown whether T3 Code has the database open: ${result.stderr.trim()}`,
    );
  const holders = new Map<number, string>();
  let pid = 0;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c") && pid !== process.pid) holders.set(pid, line.slice(1));
  }
  return [...holders].map(([id, name]) => `${name} (pid ${id})`);
}

const fileSize = (file: string) => (existsSync(file) ? statSync(file).size : 0);

/**
 * Reclaims uncompacted freelist pages and oversized WAL files in T3 Code's `statev2.sqlite`, only while no other
 * process has it open. On 2026-11-28 a VACUUM next to the running T3 server grew it from 4.2 GB to 7.5 GB: a server
 * connection held a read snapshot from before the VACUUM, so the checkpoint after it reported busy, the DB kept its old
 * pages, and the WAL held a second, compacted copy. The server also writes to the DB, and VACUUM holds the write lock
 * for minutes. Free disk under 2x DB size skips it too, so VACUUM can never hit `SQLITE_FULL`.
 */
export function compactT3Database(options: T3DatabaseCompactOptions = {}): string[] {
  const dbPath = options.dbPath ?? join(DEFAULT_T3_USERDATA, "statev2.sqlite");
  if (!existsSync(dbPath)) return [`${dbPath} is missing`];

  const dryRun = options.dryRun ?? false;
  const minReclaimBytes = options.minReclaimBytes ?? MIN_VACUUM_RECLAIM_BYTES;
  const minWalBytes = options.minWalBytes ?? MIN_WAL_CHECKPOINT_BYTES;
  const minFreeFloorBytes = options.minFreeFloorBytes ?? MIN_VACUUM_FREE_FLOOR_BYTES;
  const freeSpace = options.freeSpace ?? freeBytes;
  const otherHolders = options.otherHolders ?? lsofHolders;
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const totalBytes = () => fileSize(dbPath) + fileSize(walPath) + fileSize(shmPath);

  const ro = new Database(dbPath, { readonly: true });
  let freelistBytes = 0;
  try {
    const pageSize =
      (ro.query("PRAGMA page_size").get() as { page_size: number } | null)?.page_size ?? 4096;
    const freelistCount =
      (ro.query("PRAGMA freelist_count").get() as { freelist_count: number } | null)
        ?.freelist_count ?? 0;
    freelistBytes = freelistCount * pageSize;
  } finally {
    ro.close();
  }

  const dbBytes = fileSize(dbPath);
  const walBytes = fileSize(walPath);
  const state = `${human(freelistBytes)} freelist in ${human(dbBytes)} DB, ${human(walBytes)} WAL`;
  const needsVacuum = freelistBytes >= minReclaimBytes;
  const needsCheckpoint = walBytes >= minWalBytes;

  if (!needsVacuum && !needsCheckpoint) return [`statev2.sqlite: clean (${state})`];
  const holders = otherHolders([dbPath, walPath].filter(existsSync));
  if (holders.length)
    return [
      `statev2.sqlite: skipped while ${holders.join(", ")} has it open (${state})${needsVacuum ? "; quit T3 Code, then run `cron cleanup` to compact it" : ""}`,
    ];
  if (needsVacuum) {
    const requiredFree = Math.max(dbBytes * 2, minFreeFloorBytes);
    const available = freeSpace();
    if (available < requiredFree)
      return [
        `statev2.sqlite: skipped VACUUM (need ${human(requiredFree)} free for ${human(dbBytes)} DB, only ${human(available)} free)`,
      ];
  }
  if (dryRun)
    return [
      `statev2.sqlite: would ${needsVacuum ? "VACUUM and " : ""}checkpoint the WAL (${state})`,
    ];

  const before = totalBytes();
  const rw = new Database(dbPath);
  try {
    rw.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000};`);
    const checkpoint = () => rw.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as CheckpointResult;
    const first = checkpoint();
    if (checkpointBlocked(first))
      return [
        `statev2.sqlite: skipped, a reader that opened since the open-file check blocks the WAL checkpoint (${first.checkpointed} of ${first.log} frames copied; ${state})`,
      ];
    if (needsVacuum) {
      rw.exec("VACUUM;");
      const second = checkpoint();
      if (checkpointBlocked(second))
        return [
          `statev2.sqlite: VACUUM ran, but a reader that opened during it blocks the checkpoint (${second.checkpointed} of ${second.log} frames copied), so it takes ${human(totalBytes())} instead of ${human(before)} until its next checkpoint`,
        ];
    }
  } finally {
    rw.close();
  }
  const after = totalBytes();
  return [
    `statev2.sqlite: ${needsVacuum ? "compacted" : "checkpointed WAL"} ${human(before)} → ${human(after)} (${human(Math.max(0, before - after))} reclaimed)`,
  ];
}

export function cleanT3Userdata(
  options: T3ArtifactOptions & T3DatabaseCompactOptions = {},
): string[] {
  const userdataDir = options.userdataDir ?? DEFAULT_T3_USERDATA;
  const dbPath = options.dbPath ?? join(userdataDir, "statev2.sqlite");
  return [
    ...pruneStaleT3Artifacts({ ...options, userdataDir }),
    ...compactT3Database({ ...options, dbPath }),
  ];
}
