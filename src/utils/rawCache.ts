import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  addDays,
  addWeeks,
  format,
  getISOWeek,
  getISOWeekYear,
  parseISO,
  startOfDay,
  startOfISOWeek,
} from "date-fns";

/**
 * Raw API responses, kept in the git-ignored `data/` folder at the repo root, one file per chunk: a day, an ISO week,
 * or one record. A chunk pulled after its period settled is done (`<chunk>.json`) and is never pulled again. One
 * pulled earlier is partial (`<chunk>.partial.json`): it is stored for reading by hand and pulled again on the next
 * run, so a run only fetches the chunks that are not done yet.
 */
export const RAW_DATA_DIR = path.resolve(import.meta.dir, "..", "..", "data");

const DAY_MS = 24 * 60 * 60_000;
const FIRST_UTC_MONDAY = Date.UTC(1970, 0, 5);
const day = (date: Date) => format(date, "yyyy-MM-dd");

export interface Chunk {
  /** Path under the data folder, without an extension. */
  key: string;
  /** A pull at or after this time (epoch ms) is final. */
  settledAt: number;
  /** Data with no period: the stored copy is replaced on every run. */
  latest?: true;
}

/** A chunk of instants: [start, end) in epoch ms. */
export interface SpanChunk extends Chunk {
  start: number;
  end: number;
}

export interface WeekChunk extends Chunk {
  /** First and last day (YYYY-MM-DD) to request; the last is capped at today. */
  from: string;
  to: string;
  /** The week as instants: local Monday 00:00 to the next Monday 00:00. */
  start: Date;
  end: Date;
}

let refresh = false;
const inFlight = new Map<string, Promise<unknown>>();
const tally = { read: 0, pulled: 0, partial: 0 };

/**
 * Call once per CLI run with the `--refresh` flag: with it, done chunks are pulled again and replaced. Also reports on
 * stderr, when the process ends, how many chunks came from disk and how many were pulled.
 */
export function startRawCache(options: { refresh: boolean }): void {
  refresh = options.refresh;
  process.once("exit", () => {
    if (tally.read + tally.pulled === 0) return;
    const partial = tally.partial
      ? ` (${tally.partial} of them before their period settled, so the next run pulls those again)`
      : "";
    console.error(
      `Raw data in ${RAW_DATA_DIR}: ${tally.read} chunks read from disk, ${tally.pulled} pulled${partial}.`,
    );
  });
}

export const REFRESH_OPTION = {
  type: "boolean",
  default: false,
  global: true,
  describe: `Pull again and replace the raw chunks already stored as done in ${RAW_DATA_DIR} (use after editing or deleting data at the source)`,
} as const;

/** One local day; done once pulled `settleDays` after the day ended. */
export function dayChunk(dataset: string, date: string, settleDays: number): Chunk {
  const end = addDays(startOfDay(parseISO(date)), 1);
  return { key: `${dataset}/${date}`, settledAt: end.getTime() + settleDays * DAY_MS };
}

/** The ISO weeks (Monday to Sunday) that cover `from`..`to`, so the same weeks come back whatever range is asked. */
export function weekChunks(dataset: string, from: Date, to: Date, settleDays: number): WeekChunk[] {
  const today = startOfDay(new Date());
  const chunks: WeekChunk[] = [];
  const last = to > today ? today : to;
  for (let start = startOfISOWeek(from); start <= last; start = addWeeks(start, 1)) {
    const end = addWeeks(start, 1);
    const sunday = addDays(end, -1);
    chunks.push({
      key: `${dataset}/${getISOWeekYear(start)}-W${String(getISOWeek(start)).padStart(2, "0")}`,
      settledAt: end.getTime() + settleDays * DAY_MS,
      from: day(start),
      to: day(sunday > today ? today : sunday),
      start,
      end,
    });
  }
  return chunks;
}

function spanChunks(
  dataset: string,
  start: number,
  end: number,
  settleDays: number,
  length: number,
  origin: number,
  name: (start: number) => string,
): SpanChunk[] {
  const chunks: SpanChunk[] = [];
  const last = Math.min(end, Date.now());
  for (
    let from = start - ((((start - origin) % length) + length) % length);
    from < last;
    from += length
  ) {
    chunks.push({
      key: `${dataset}/${name(from)}`,
      settledAt: from + length + settleDays * DAY_MS,
      start: from,
      end: from + length,
    });
  }
  return chunks;
}

/**
 * The UTC days that cover [start, end), up to now. For data addressed by instant rather than by calendar date: a UTC
 * chunk holds the same instants whatever time zone the machine is in when it pulls.
 */
export function utcDayChunks(
  dataset: string,
  start: number,
  end: number,
  settleDays: number,
): SpanChunk[] {
  return spanChunks(dataset, start, end, settleDays, DAY_MS, 0, (from) =>
    new Date(from).toISOString().slice(0, 10),
  );
}

/** The UTC ISO weeks (Monday 00:00Z to the next) that cover [start, end), up to now. */
export function utcWeekChunks(
  dataset: string,
  start: number,
  end: number,
  settleDays: number,
): SpanChunk[] {
  return spanChunks(dataset, start, end, settleDays, 7 * DAY_MS, FIRST_UTC_MONDAY, (from) => {
    // An ISO week belongs to the year of its Thursday.
    const thursday = new Date(from + 3 * DAY_MS);
    const year = thursday.getUTCFullYear();
    const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) + 1;
    return `${year}-W${String(week).padStart(2, "0")}`;
  });
}

/** A record that never changes once it exists, such as one activity's samples. */
export function recordChunk(dataset: string, id: string | number): Chunk {
  return { key: `${dataset}/${id}`, settledAt: 0 };
}

/** Data with no period, such as a profile: stored, and pulled again every run. */
export function latestChunk(dataset: string): Chunk {
  return { key: `${dataset}/latest`, settledAt: 0, latest: true };
}

function write(file: string, content: string | Uint8Array): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, file);
}

async function load<T>(
  chunk: Chunk,
  extension: string,
  fetch: () => Promise<T>,
  encode: (value: T) => string | Uint8Array,
  decode: (content: Buffer) => T,
): Promise<T> {
  const base = path.join(RAW_DATA_DIR, chunk.key);
  const done = `${base}.${extension}`;
  const partial = `${base}.partial.${extension}`;
  if (!refresh && !chunk.latest && existsSync(done)) {
    tally.read += 1;
    return decode(readFileSync(done));
  }
  const running = inFlight.get(done) as Promise<T> | undefined;
  if (running) return running;
  const pull = (async () => {
    const startedAt = Date.now();
    const value = await fetch();
    const settled = startedAt >= chunk.settledAt;
    write(settled ? done : partial, encode(value));
    rmSync(settled ? partial : done, { force: true });
    tally.pulled += 1;
    if (!settled) tally.partial += 1;
    return value;
  })();
  inFlight.set(done, pull);
  try {
    return await pull;
  } finally {
    inFlight.delete(done);
  }
}

export function cachedJson<T>(chunk: Chunk, fetch: () => Promise<T>): Promise<T> {
  return load(
    chunk,
    "json",
    fetch,
    (value) => JSON.stringify(value ?? null),
    (content) => JSON.parse(content.toString("utf8")) as T,
  );
}

export function cachedBytes(
  chunk: Chunk,
  extension: string,
  fetch: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  return load(
    chunk,
    extension,
    fetch,
    (value) => value,
    (content) => new Uint8Array(content),
  );
}

/** Forgets a chunk whose source data changed, so the next run pulls it again. */
export function dropChunk(chunk: Chunk, extension = "json"): void {
  const base = path.join(RAW_DATA_DIR, chunk.key);
  rmSync(`${base}.${extension}`, { force: true });
  rmSync(`${base}.partial.${extension}`, { force: true });
}
