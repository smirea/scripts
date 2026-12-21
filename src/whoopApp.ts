import { format, isValid, parseISO } from "date-fns";

import { formatDurationMilliseconds, formatOffsetTime } from "./utils/date";
import { formatDisplayNumber } from "./utils/output";

/**
 * Client for A Better Me's Cloudflare Worker WHOOP cache (`ABM_API_URL`, authenticated with `ABM_OWNER_TOKEN`).
 *
 * Because WHOOP invalidates the previous Cognito refresh token on every rotation, Cloudflare's Space Durable Object is
 * the single owner of the rotating WHOOP session and the persistent SQLite cache (`whoop_days`, `whoop_activities`,
 * and lossless 6-second heart-rate runs in `_whoop_hr_6s`). Local CLI runs never store a local token file or write a
 * duplicate disk cache: they ask Cloudflare to sync any missing/unsettled days and read directly from it.
 */

const REQUEST_TIMEOUT_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_SYNC_BATCHES = 20;
const STEP_6_MAX_DAYS = 14;
const STEP_COARSE_MAX_DAYS = 90;
const KEEPALIVE_STALE_SYNC_MS = 2 * 60 * 60_000;
const KEEPALIVE_TOKEN_MARGIN_MS = 12 * 60 * 60_000;

const SIGN_IN_STEPS = [
  "Run `whoop-pull --app-login` to sign in once in an isolated Chrome window and push the rotating session to Cloudflare,",
  "or pass `whoop-pull --app-refresh-token <whoop-auth-refresh-token>` copied from DevTools > Application > Cookies > .whoop.com.",
].join(" ");

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface WhoopCloudConfig {
  apiUrl: string;
  ownerToken: string;
  fetchFn?: FetchLike;
}

export interface WhoopCloudStatus {
  configured: boolean;
  token: {
    userId: number | null;
    clientId: string | null;
    hasRefreshToken: boolean;
    expiresAt: string | null;
    savedAt: string | null;
    refreshedAt: string | null;
    accessValid: boolean;
    canRefresh: boolean;
  };
  cache: {
    dayCount: number;
    settledDayCount: number;
    hr6sDayCount: number;
    earliestDay: string | null;
    latestDay: string | null;
  };
  lastSyncAt: number | null;
  lastFullSyncAt: number | null;
  backoffUntil: number | null;
  consecutiveRateLimits: number;
  authError: string | null;
  lastError: string | null;
  lastSyncedDays: string[];
  timeZone: string | null;
}

export type WhoopSyncOutcome =
  | {
      status: "synced";
      days: string[];
      fetchedDays: string[];
      remainingDays: string[];
      activities: number;
      syncedAt: string;
    }
  | { status: "throttled"; lastSyncAt: string; nextAllowedAt: string }
  | { status: "backoff"; backoffUntil: string; reason: string }
  | { status: "auth_required"; reason: string }
  | { status: "unavailable"; reason: string }
  | { status: "unconfigured" };

export interface WhoopTokenPushInput {
  accessToken?: string;
  refreshToken?: string;
  clientId?: string;
}

export interface WhoopTokenPushResult {
  userId: number;
  clientId: string;
  expiresAt: string;
  hasRefreshToken: boolean;
}

export interface StrainContributor {
  value: string | null;
  baseline: string | null;
  trend: string | null;
}

export interface StrainContributors {
  hrZones1To3: StrainContributor;
  hrZones4To5: StrainContributor;
  strengthTime: StrainContributor;
  steps: StrainContributor;
}

export interface WhoopDayRecord {
  id: string;
  cycleId: number | null;
  startedAt: string | null;
  endedAt: string | null;
  dataState: string | null;
  timezoneOffset: string | null;
  strain: number | null;
  rawDayStrain: number | null;
  strainTarget: number | null;
  strainTargetLow: number | null;
  strainTargetHigh: number | null;
  kilojoules: number | null;
  avgHeartRate: number | null;
  maxHeartRate: number | null;
  recoveryScore: number | null;
  restingHeartRate: number | null;
  hrvMs: number | null;
  spo2Avg: number | null;
  skinTempC: number | null;
  respiratoryRate: number | null;
  sleepScore: number | null;
  sleepStartAt: string | null;
  sleepEndAt: string | null;
  sleepSeconds: number | null;
  deepSeconds: number | null;
  lightSeconds: number | null;
  remSeconds: number | null;
  awakeSeconds: number | null;
  sleepEfficiency: number | null;
  sleepConsistency: number | null;
  sleepNeedSeconds: number | null;
  sleepDebtSeconds: number | null;
  steps: number | null;
  contributors: StrainContributors | null;
  syncedAt: string;
  settled: boolean;
  stressSeries: [number, number][];
  heartRateSeries: [number, number][];
}

export interface WhoopActivityRecord {
  id: string;
  cycleId: number | null;
  day: string;
  name: string;
  activityType: string;
  sportId: number | null;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  strain: number | null;
  rawIntensityScore: number | null;
  cumulativeWorkoutIntensity: number | null;
  calories: number | null;
  kilojoules: number | null;
  averageHeartRate: number | null;
  maxHeartRate: number | null;
  zoneDurations: Record<string, number> | null;
  heartRateSeries: [number, number][];
}

export interface WhoopHeartRateSample {
  time: number;
  bpm: number;
}

export interface StrainGraphWorkout {
  activityId: string;
  type: string;
  activityType: string;
  sportId: number | null;
  start: string;
  end: string;
  durationSeconds: number;
  strain: number | null;
  rawIntensityScore: number | null;
  cumulativeWorkoutIntensity: number | null;
  avgHeartRate: number | null;
  maxHeartRate: number | null;
  calories: number | null;
  kilojoules: number | null;
  zoneDurationsSeconds: Record<string, number> | null;
}

export interface StrainGraphDay {
  date: string;
  cycleId: number | null;
  start: string | null;
  end: string | null;
  dataState: string | null;
  settled: boolean;
  strain: number | null;
  rawDayStrain: number | null;
  kilojoules: number | null;
  avgHeartRate: number | null;
  maxHeartRate: number | null;
  recoveryScore: number | null;
  restingHeartRate: number | null;
  hrvMs: number | null;
  target: { value: number | null; low: number | null; high: number | null } | null;
  contributors: StrainContributors | null;
  workouts: StrainGraphWorkout[];
  heartRateSampleCount: number;
  heartRate: WhoopHeartRateSample[];
}

export interface StrainGraphResult {
  range: {
    start: string;
    end: string;
    stepSeconds: 6 | 60 | 600;
  };
  note: string;
  days: StrainGraphDay[];
  raw?: {
    deepDiveByDate: Record<string, unknown>;
    strainTrends: unknown;
    dayStrainTrend: unknown;
    tiltViewByDate: Record<string, unknown>;
  };
}

export interface DailyStatsRow {
  date: string;
  strain: number | null;
  recovery: number | null;
  RHR: number | null;
  HRV: number | null;
  activities: string;
  sleep_start: string;
  sleep_duration: string;
  sleep_rem: string;
  sleep_deep: string;
  sleep_light: string;
  sleep_efficiency: number | null;
  sleep_performance: number | null;
  sleep_consistency: number | null;
}

export interface KeepAliveResult {
  action: "healthy" | "synced" | "auth-required" | "dry-run";
  message: string;
  expiresAt?: string | null;
}

export class WhoopCloudAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhoopCloudAuthError";
  }
}

export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Chicago";
}

export function addUtcDays(day: string, delta: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new Error(`Invalid calendar day: ${day}`);
  return new Date(ms + delta * DAY_MS).toISOString().slice(0, 10);
}

/** Splits an inclusive `[from, to]` YYYY-MM-DD range into contiguous chunks of at most `maxSpanDays` days. */
export function splitDayRange(
  from: string,
  to: string,
  maxSpanDays: number,
): { from: string; to: string }[] {
  if (!Number.isInteger(maxSpanDays) || maxSpanDays < 1) {
    throw new Error(`maxSpanDays must be a positive integer (got ${maxSpanDays})`);
  }
  if (from > to) {
    throw new Error(`Start date (${from}) must be on or before end date (${to}).`);
  }
  const chunks: { from: string; to: string }[] = [];
  let cursor = from;
  while (cursor <= to) {
    const candidateEnd = addUtcDays(cursor, maxSpanDays - 1);
    const chunkEnd = candidateEnd < to ? candidateEnd : to;
    chunks.push({ from: cursor, to: chunkEnd });
    cursor = addUtcDays(chunkEnd, 1);
  }
  return chunks;
}

export function requireWhoopCloudConfig(config: {
  apiUrl?: string;
  ownerToken?: string;
  fetchFn?: FetchLike;
}): WhoopCloudConfig {
  const apiUrl = (config.apiUrl ?? "").trim().replace(/\/+$/, "");
  if (!apiUrl) {
    throw new Error(
      "ABM_API_URL is not set. Set ABM_API_URL=https://a-better-me.stf.lol in ~/code/scripts/.env.local.",
    );
  }
  const ownerToken = (config.ownerToken ?? "").trim();
  if (!ownerToken) {
    throw new Error(
      "ABM_OWNER_TOKEN is not set. Copy OWNER_TOKEN from a-better-me prod into ~/code/scripts/.env.local as ABM_OWNER_TOKEN and run `env-manager up`.",
    );
  }
  return { apiUrl, ownerToken, fetchFn: config.fetchFn };
}

export class WhoopAppApi {
  private readonly apiUrl: string;
  private readonly ownerToken: string;
  private readonly fetchFn: FetchLike;

  private constructor(config: WhoopCloudConfig) {
    this.apiUrl = config.apiUrl;
    this.ownerToken = config.ownerToken;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  static connect(config: {
    apiUrl?: string;
    ownerToken?: string;
    fetchFn?: FetchLike;
  }): WhoopAppApi {
    return new WhoopAppApi(requireWhoopCloudConfig(config));
  }

  get baseUrl(): string {
    return this.apiUrl;
  }

  private async request<T>(pathWithQuery: string, init: RequestInit = {}): Promise<T> {
    const url = `${this.apiUrl}${pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`}`;
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.ownerToken}`);
    headers.set("accept", "application/json");
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const res = await this.fetchFn(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers,
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const parsed = JSON.parse(text) as { error?: string; message?: string };
        detail = parsed.error ?? parsed.message ?? detail;
      } catch {
        // Non-JSON response body.
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `A Better Me API rejected ABM_OWNER_TOKEN (${res.status} on ${pathWithQuery}): ${detail}. Update ABM_OWNER_TOKEN in ~/code/scripts/.env.local.`,
        );
      }
      throw new Error(
        `A Better Me API ${init.method ?? "GET"} ${pathWithQuery} failed (${res.status}): ${detail}`,
      );
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  status(): Promise<WhoopCloudStatus> {
    return this.request<WhoopCloudStatus>("/api/whoop/status");
  }

  setToken(input: WhoopTokenPushInput): Promise<WhoopTokenPushResult> {
    return this.request<WhoopTokenPushResult>("/api/whoop/token", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  sync(options?: {
    from?: string;
    to?: string;
    days?: number;
    force?: boolean;
    refresh?: boolean;
    timeZone?: string;
  }): Promise<WhoopSyncOutcome> {
    const params = new URLSearchParams();
    if (options?.from) params.set("from", options.from);
    if (options?.to) params.set("to", options.to);
    if (options?.days !== undefined) params.set("days", String(options.days));
    if (options?.force) params.set("force", "1");
    if (options?.refresh) params.set("refresh", "1");
    params.set("tz", options?.timeZone ?? deviceTimeZone());
    return this.request<WhoopSyncOutcome>(`/api/whoop/sync?${params.toString()}`, {
      method: "POST",
    });
  }

  /**
   * Ensures Cloudflare has synced `[from, to]` before reading cached tables.
   * Settled days never hit WHOOP unless `refresh` is set; multi-week uncached ranges are synced in 14-day batches.
   */
  async ensureSynced(options: {
    from: string;
    to: string;
    refresh?: boolean;
    timeZone?: string;
  }): Promise<WhoopSyncOutcome> {
    const tz = options.timeZone ?? deviceTimeZone();
    let batchFrom = options.from;
    let batchTo = options.to;
    let lastOutcome: WhoopSyncOutcome | null = null;

    for (let batch = 0; batch < MAX_SYNC_BATCHES; batch += 1) {
      const outcome = await this.sync({
        from: batchFrom,
        to: batchTo,
        force: Boolean(options.refresh),
        refresh: Boolean(options.refresh),
        timeZone: tz,
      });
      lastOutcome = outcome;

      if (outcome.status === "auth_required") {
        throw new WhoopCloudAuthError(
          `Cloudflare WHOOP session needs sign-in (${outcome.reason}). ${SIGN_IN_STEPS}`,
        );
      }
      if (outcome.status === "unconfigured") {
        throw new WhoopCloudAuthError(
          `Cloudflare has no WHOOP session configured yet. ${SIGN_IN_STEPS}`,
        );
      }
      if (outcome.status === "backoff") {
        console.error(
          `Cloudflare WHOOP sync is rate-limited until ${outcome.backoffUntil} (${outcome.reason}); serving cached data.`,
        );
        return outcome;
      }
      if (outcome.status === "unavailable") {
        console.error(
          `Cloudflare WHOOP sync was temporarily unavailable (${outcome.reason}); serving cached data.`,
        );
        return outcome;
      }
      if (outcome.status !== "synced" || outcome.remainingDays.length === 0) {
        return outcome;
      }

      const nextFrom = outcome.remainingDays[0]!;
      const nextTo = outcome.remainingDays.at(-1)!;
      if (nextFrom === batchFrom && nextTo === batchTo) {
        return outcome;
      }
      batchFrom = nextFrom;
      batchTo = nextTo;
    }

    return lastOutcome!;
  }

  /** Lists cached `whoop_days` rows in `[from, to]`, newest first. */
  async days(options: { from: string; to: string }): Promise<WhoopDayRecord[]> {
    const items: WhoopDayRecord[] = [];
    const limit = 500;
    for (let offset = 0; ; offset += limit) {
      const params = new URLSearchParams({
        from: options.from,
        to: options.to,
        limit: String(limit),
        offset: String(offset),
      });
      const page = await this.request<{ total: number; items: WhoopDayRecord[] }>(
        `/api/whoop-days?${params.toString()}`,
      );
      items.push(...page.items);
      if (items.length >= page.total || page.items.length < limit) break;
    }
    return items;
  }

  /** Lists cached `whoop_activities` rows belonging to calendar days `[from, to]`, newest first. */
  async activities(options: { from: string; to: string }): Promise<WhoopActivityRecord[]> {
    const fromInstant = `${addUtcDays(options.from, -1)}T00:00:00Z`;
    const toInstant = `${addUtcDays(options.to, 2)}T00:00:00Z`;
    const items: WhoopActivityRecord[] = [];
    const limit = 500;
    for (let offset = 0; ; offset += limit) {
      const params = new URLSearchParams({
        from: fromInstant,
        to: toInstant,
        limit: String(limit),
        offset: String(offset),
      });
      const page = await this.request<{ total: number; items: WhoopActivityRecord[] }>(
        `/api/whoop-activities?${params.toString()}`,
      );
      items.push(...page.items);
      if (items.length >= page.total || page.items.length < limit) break;
    }
    return items.filter((activity) => activity.day >= options.from && activity.day <= options.to);
  }

  /**
   * Fetches cached WHOOP strain graph data (strain, targets, contributors, workouts, and continuous HR) from
   * Cloudflare after ensuring any missing/unsettled days in `[from, to]` are synced.
   */
  async strainGraph(options: {
    from?: string;
    to?: string;
    start?: Date;
    end?: Date;
    stepSeconds?: 6 | 60 | 600;
    refresh?: boolean;
    includeRaw?: boolean;
    timeZone?: string;
  }): Promise<StrainGraphResult> {
    const from = options.from ?? (options.start ? format(options.start, "yyyy-MM-dd") : undefined);
    const to = options.to ?? (options.end ? format(options.end, "yyyy-MM-dd") : undefined);
    if (!from || !to) {
      throw new Error("strainGraph requires from/to or start/end dates.");
    }
    const stepSeconds = options.stepSeconds ?? 6;
    const tz = options.timeZone ?? deviceTimeZone();

    await this.ensureSynced({ from, to, refresh: options.refresh, timeZone: tz });

    const maxSpan = stepSeconds === 6 ? STEP_6_MAX_DAYS : STEP_COARSE_MAX_DAYS;
    const chunks = splitDayRange(from, to, maxSpan);
    const allDays: StrainGraphDay[] = [];
    let note =
      "Served from A Better Me's Cloudflare WHOOP cache (cycles/details, Strain Coach deep-dive, workouts, and continuous 6-second heart_rate resampled to stepSeconds).";

    for (const chunk of chunks) {
      const params = new URLSearchParams({
        from: chunk.from,
        to: chunk.to,
        step: String(stepSeconds),
        tz,
      });
      const part = await this.request<StrainGraphResult>(
        `/api/whoop-strain-graph?${params.toString()}`,
      );
      note = part.note;
      allDays.push(...part.days);
    }

    const dedupedDays = [...new Map(allDays.map((day) => [day.date, day])).values()].toSorted(
      (a, b) => a.date.localeCompare(b.date),
    );

    const result: StrainGraphResult = {
      range: { start: from, end: to, stepSeconds },
      note,
      days: dedupedDays,
    };

    if (options.includeRaw) {
      const deepDiveByDate: Record<string, unknown> = {};
      const tiltViewByDate: Record<string, unknown> = {};
      for (const day of dedupedDays) {
        const [deepDive, tiltView] = await Promise.all([
          this.proxyGet("/home-service/v1/deep-dive/strain", { date: day.date }),
          this.proxyGet("/home-service/v1/tilt-view", { date: day.date }),
        ]);
        deepDiveByDate[day.date] = deepDive;
        tiltViewByDate[day.date] = tiltView;
      }
      const [strainTrends, dayStrainTrend] = await Promise.all([
        this.proxyGet("/home-service/v1/deep-dive/strain/trends", { date: to }),
        this.proxyGet("/progression-service/v3/trends/DAY_STRAIN", { endDate: to }),
      ]);
      result.raw = { deepDiveByDate, strainTrends, dayStrainTrend, tiltViewByDate };
    }

    return result;
  }

  /** Proxies an arbitrary WHOOP app API path through Cloudflare using Cloudflare's rotating token. */
  proxyGet<T = unknown>(
    pathname: string,
    params: Record<string, string | number> = {},
  ): Promise<T> {
    let normalizedPath = pathname.trim();
    if (/^https?:\/\//i.test(normalizedPath)) {
      const parsed = new URL(normalizedPath);
      if (parsed.origin !== "https://api.prod.whoop.com") {
        throw new Error(
          `--app-get only allows https://api.prod.whoop.com paths (got ${parsed.origin}).`,
        );
      }
      normalizedPath = `${parsed.pathname}${parsed.search}`;
    }
    const query = new URLSearchParams();
    query.set("path", normalizedPath);
    for (const [key, value] of Object.entries(params)) {
      query.set(key, String(value));
    }
    return this.request<T>(`/api/whoop/proxy?${query.toString()}`);
  }

  /**
   * Verifies Cloudflare's WHOOP session health and triggers a sync/keepalive when stale or forced.
   * Used by nightly `cron` to surface auth issues early.
   */
  async keepAlive(options?: {
    force?: boolean;
    dryRun?: boolean;
    timeZone?: string;
  }): Promise<KeepAliveResult> {
    const status = await this.status();
    if (!status.configured || !status.token.canRefresh) {
      return {
        action: "auth-required",
        message: `Cloudflare WHOOP session is not configured or has no refresh token. ${SIGN_IN_STEPS}`,
        expiresAt: status.token.expiresAt,
      };
    }
    if (status.authError) {
      return {
        action: "auth-required",
        message: `Cloudflare WHOOP session rejected (${status.authError}). ${SIGN_IN_STEPS}`,
        expiresAt: status.token.expiresAt,
      };
    }

    const now = Date.now();
    const expiresMs = status.token.expiresAt ? Date.parse(status.token.expiresAt) : 0;
    const syncStale = !status.lastSyncAt || now - status.lastSyncAt >= KEEPALIVE_STALE_SYNC_MS;
    const tokenNearExpiry = !expiresMs || expiresMs - KEEPALIVE_TOKEN_MARGIN_MS <= now;
    const needsSync = Boolean(options?.force) || syncStale || tokenNearExpiry;

    if (!needsSync) {
      return {
        action: "healthy",
        message: `Cloudflare WHOOP session for user ${status.token.userId} is healthy (${status.cache.dayCount} cached days; access expires ${status.token.expiresAt}).`,
        expiresAt: status.token.expiresAt,
      };
    }
    if (options?.dryRun) {
      return {
        action: "dry-run",
        message: `Would trigger Cloudflare WHOOP sync/keepalive on ${this.apiUrl} for user ${status.token.userId} (access expires ${status.token.expiresAt}).`,
        expiresAt: status.token.expiresAt,
      };
    }

    const outcome = await this.sync({
      force: Boolean(options?.force),
      timeZone: options?.timeZone ?? deviceTimeZone(),
    });
    if (outcome.status === "auth_required" || outcome.status === "unconfigured") {
      return {
        action: "auth-required",
        message: `Cloudflare WHOOP session needs sign-in (${outcome.status === "auth_required" ? outcome.reason : "unconfigured"}). ${SIGN_IN_STEPS}`,
        expiresAt: status.token.expiresAt,
      };
    }
    const after = await this.status();
    return {
      action: "synced",
      message: `Cloudflare WHOOP sync ${outcome.status} for user ${after.token.userId} (${after.cache.dayCount} cached days; access expires ${after.token.expiresAt}).`,
      expiresAt: after.token.expiresAt,
    };
  }
}

/** Converts Cloudflare's `whoop_days` + `whoop_activities` rows into `whoop-pull`'s daily summary rows, newest first. */
export function buildDailyStatsRowsFromCloud(
  days: readonly WhoopDayRecord[],
  activities: readonly WhoopActivityRecord[],
): DailyStatsRow[] {
  const activitiesByDay = new Map<string, WhoopActivityRecord[]>();
  for (const activity of activities) {
    const list = activitiesByDay.get(activity.day);
    if (list) list.push(activity);
    else activitiesByDay.set(activity.day, [activity]);
  }

  return [...days]
    .toSorted((a, b) => b.id.localeCompare(a.id))
    .map((day) => {
      const dayActivities = [...(activitiesByDay.get(day.id) ?? [])].toSorted((a, b) =>
        a.startedAt.localeCompare(b.startedAt),
      );
      return {
        date: day.id,
        strain: formatDisplayNumber(day.strain),
        recovery: formatDisplayNumber(day.recoveryScore),
        RHR: formatDisplayNumber(day.restingHeartRate),
        HRV: formatDisplayNumber(day.hrvMs),
        activities: dayActivities
          .map((act) => formatCloudActivity(act, day.timezoneOffset))
          .join("\n"),
        sleep_start: formatStartTime(day.sleepStartAt, day.timezoneOffset),
        sleep_duration: formatDurationMilliseconds(
          day.sleepSeconds != null ? day.sleepSeconds * 1000 : null,
        ),
        sleep_rem: formatDurationMilliseconds(
          day.remSeconds != null ? day.remSeconds * 1000 : null,
        ),
        sleep_deep: formatDurationMilliseconds(
          day.deepSeconds != null ? day.deepSeconds * 1000 : null,
        ),
        sleep_light: formatDurationMilliseconds(
          day.lightSeconds != null ? day.lightSeconds * 1000 : null,
        ),
        sleep_efficiency: formatDisplayNumber(day.sleepEfficiency),
        sleep_performance: formatDisplayNumber(day.sleepScore),
        sleep_consistency: formatDisplayNumber(day.sleepConsistency),
      };
    });
}

function formatCloudActivity(activity: WhoopActivityRecord, timezoneOffset: string | null): string {
  const name = activity.name.trim() || "workout";
  const strain = formatDisplayNumber(activity.strain);
  const at = formatStartTime(activity.startedAt, timezoneOffset);
  const duration = formatDurationMilliseconds(
    activity.durationSeconds > 0 ? activity.durationSeconds * 1000 : null,
  );
  const details = [at ? `at ${at}` : "", duration ? `for ${duration}` : ""].filter(Boolean);
  if (details.length === 0) return name;
  if (strain == null) return `${name} ${details.join(" ")}`;
  return `${name}: ${strain} strain ${details.join(" ")}`;
}

function formatStartTime(
  iso: string | null | undefined,
  timezoneOffset: string | null | undefined,
): string {
  if (!iso) return "";
  const withOffset = formatOffsetTime(iso, timezoneOffset);
  if (withOffset) return withOffset;
  const parsed = parseISO(iso);
  return isValid(parsed) ? format(parsed, "HH:mm") : "";
}

export {
  decodeJwtClaims,
  isWhoopDomain,
  loginWhoopAppInIsolatedBrowser,
  pickWhoopCookies,
  WHOOP_WEB_CLIENT_ID,
  type CapturedBrowserTokens,
  type CdpCookie,
  type JwtClaims,
} from "./whoopBrowserLogin";
