import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { format } from "date-fns";

import { cachedJson, dayChunk, utcDayChunks, utcWeekChunks } from "./utils/rawCache";

/**
 * The WHOOP app's own API, which serves what the developer API lacks: continuous 6-second heart rate, raw unscaled
 * strain, Strain Coach targets/contributors, weekly trends, tilt-view HR plots, stress monitor, and per-cycle workouts.
 * Unofficial.
 *
 * Password login via Cognito is blocked by WHOOP's SEON fraud check (verified 2026-12-20: `USER_PASSWORD_AUTH` returns
 * `401 Authentication Failed` on Web, Android, and iOS clients) and direct Cognito requires `SECRET_HASH`.
 * Refreshing an existing session does NOT require a browser or MFA: `POST /auth-service/v3/whoop/` (`REFRESH_TOKEN_AUTH`)
 * rotates both the 24-hour access token and the refresh token directly (the older `/auth-service/v2/whoop/refresh`
 * rejects current web Cognito refresh tokens with 401).
 *
 * Because WHOOP invalidates the previous refresh token on every refresh:
 * - One-time login (`whoop-pull --app-login`) runs in a fresh temporary browser profile so nothing else touches the
 *   session, auto-fills email/password if `WHOOP_CREDENTIALS` is set (never touching any CAPTCHA), captures
 *   `whoop-auth-token` and `whoop-auth-refresh-token`, and deletes the temp profile immediately.
 * - Every refresh takes an exclusive lock file, reloads disk first, and persists the rotated refresh token atomically
 *   before returning the new access token.
 * - Nightly `cron` calls `--app-keepalive` so the rolling refresh token stays alive even across idle months.
 */

export const WHOOP_APP_TOKEN_FILE = path.join(os.homedir(), ".config", "whoop", "app_tokens.json");
const WHOOP_APP_LOCK_FILE = `${WHOOP_APP_TOKEN_FILE}.lock`;

const API_BASE = "https://api.prod.whoop.com";
const COGNITO_PROXY_URL = `${API_BASE}/auth-service/v3/whoop/`;
export const WHOOP_WEB_CLIENT_ID = "37365lrcda1js3fapqfe2n40eh";

const COGNITO_USER_AGENT =
  "aws-sdk-swift/1.7.93 ua/2.1 api/cognito_identity_provider#1.7.93 os/ios#27.0.0 lang/swift#5.10 m/D,N,Z,b";
const IOS_APP_VERSION = "5.81.0";
const IOS_BUILD_NUMBER = "797255";
const IOS_BUNDLE_NAME = "com.whoop.iphone";

// WHOOP scores a cycle within hours of its end; two days also covers a strap that synced late.
const SETTLE_DAYS = 2;
const ACCESS_REFRESH_SKEW_MS = 10 * 60_000;
const KEEPALIVE_MAX_AGE_MS = 12 * 60 * 60_000;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 15_000;
const RATE_LIMIT_RETRIES = 5;
const MAX_RATE_LIMIT_WAIT_SECONDS = 120;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_STRAIN = 21;

const SIGN_IN_STEPS = [
  "Run `whoop-pull --app-login` to sign in once in an isolated Chrome window (saves a rotating refresh token),",
  "or pass `whoop-pull --app-refresh-token <whoop-auth-refresh-token>` copied from DevTools > Application > Cookies > .whoop.com.",
].join(" ");

export interface AppToken {
  accessToken: string;
  expiresAt: number;
  userId: number;
  refreshToken?: string;
  clientId?: string;
  installationId?: string;
  savedAt?: string;
  refreshedAt?: string;
}

export interface WhoopAppTokenStatus {
  exists: boolean;
  path: string;
  userId?: number;
  clientId?: string;
  hasRefreshToken: boolean;
  expiresAt?: number;
  savedAt?: string;
  refreshedAt?: string;
  accessValid: boolean;
  canRefresh: boolean;
}

export interface WhoopHeartRateSample {
  time: number;
  bpm: number;
}

export interface WhoopWorkout {
  during: string;
  sport_id: number;
  activity_id: string;
  score: number | null;
  raw_intensity_score?: number | null;
  cumulative_workout_intensity?: number | null;
  average_heart_rate: number | null;
  max_heart_rate?: number | null;
  kilojoules?: number | null;
  zone_durations_v2?: Record<string, number> | null;
  zone_durations?: number[] | null;
}

export interface WhoopCycleDetails {
  cycle: {
    id: number;
    during: string;
    days: string;
    scaled_strain: number | null;
    day_strain?: number | null;
    day_kilojoules?: number | null;
    day_avg_heart_rate: number | null;
    day_max_heart_rate?: number | null;
    data_state?: string | null;
    timezone_offset?: string | null;
  };
  workouts: WhoopWorkout[];
  v2_activities: {
    id: string;
    type?: string | null;
    translated_type?: string | null;
    during?: string | null;
    score_type?: string | null;
    score_state?: string | null;
  }[];
}

export interface StrainContributor {
  value: string | null;
  baseline: string | null;
  trend: string | null;
}

export interface ParsedStrainDeepDive {
  score: number | null;
  target: { value: number | null; low: number | null; high: number | null } | null;
  contributors: {
    hrZones1To3: StrainContributor;
    hrZones4To5: StrainContributor;
    strengthTime: StrainContributor;
    steps: StrainContributor;
  };
}

export interface StrainGraphDay {
  date: string;
  cycleId: number;
  start: string;
  end: string | null;
  dataState: string | null;
  strain: number | null;
  rawDayStrain: number | null;
  kilojoules: number | null;
  avgHeartRate: number | null;
  maxHeartRate: number | null;
  target: ParsedStrainDeepDive["target"];
  contributors: ParsedStrainDeepDive["contributors"] | null;
  workouts: {
    activityId: string;
    type: string;
    sportId: number;
    start: string;
    end: string | null;
    strain: number | null;
    rawIntensityScore: number | null;
    cumulativeWorkoutIntensity: number | null;
    avgHeartRate: number | null;
    maxHeartRate: number | null;
    kilojoules: number | null;
    zoneDurationsSeconds: Record<string, number> | null;
  }[];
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
    cycles: WhoopCycleDetails[];
    deepDiveByDate: Record<string, unknown>;
    strainTrends: unknown;
    dayStrainTrend: unknown;
    tiltViewByDate: Record<string, unknown>;
  };
}

export class WhoopAppAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhoopAppAuthError";
  }
}

interface JwtClaims {
  exp?: number;
  client_id?: string;
  "custom:user_id"?: string | number;
}

export function decodeJwtClaims(jwt: string): JwtClaims {
  const part = jwt.split(".")[1];
  if (!part) return {};
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as JwtClaims) : {};
  } catch {
    return {};
  }
}

function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Chicago";
}

function appHeaders(token: AppToken): Record<string, string> {
  return {
    authorization: `Bearer ${token.accessToken}`,
    "user-agent": "iOS",
    "x-whoop-device-platform": "iOS",
    "x-whoop-ios-version": IOS_APP_VERSION,
    "x-whoop-ios-build-number": IOS_BUILD_NUMBER,
    "x-whoop-bundle-name": IOS_BUNDLE_NAME,
    "x-whoop-installation-identifier": token.installationId ?? randomUUID().toUpperCase(),
    "x-whoop-time-zone": deviceTimeZone(),
    "x-whoop-clock-format": "TWELVE_HOUR",
    currency: "USD",
    locale: "en_US",
    "accept-language": "en",
    accept: "*/*",
  };
}

function readTokenFile(filePath = WHOOP_APP_TOKEN_FILE): AppToken | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8")) as AppToken;
}

function writeTokenFile(token: AppToken, filePath = WHOOP_APP_TOKEN_FILE): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  const fd = openSync(temp, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, filePath);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function withTokenLock<T>(fn: () => Promise<T>, lockFile = WHOOP_APP_LOCK_FILE): Promise<T> {
  mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (isLockStale(lockFile)) {
        try {
          unlinkSync(lockFile);
          continue;
        } catch {
          // Another process removed it first; retry acquisition.
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for WHOOP token lock (${lockFile}). If no other whoop-pull process is running, delete that lock file and retry.`,
        );
      }
      await Bun.sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lockFile);
    } catch {
      // Already cleaned up.
    }
  }
}

function isLockStale(lockFile: string): boolean {
  try {
    const stat = statSync(lockFile);
    if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
    const raw = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number };
    return typeof raw.pid === "number" && !isProcessAlive(raw.pid);
  } catch {
    return true;
  }
}

interface RefreshResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  clientId?: string;
}

async function refreshViaCognitoProxy(
  refreshToken: string,
  clientId: string,
): Promise<RefreshResult> {
  const res = await fetch(COGNITO_PROXY_URL, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
      "amz-sdk-request": "attempt=1; max=2",
      "amz-sdk-invocation-id": randomUUID(),
      "user-agent": COGNITO_USER_AGENT,
      accept: "*/*",
      "accept-language": "en-US,en;q=0.9",
    },
    body: JSON.stringify({
      AuthFlow: "REFRESH_TOKEN_AUTH",
      AuthParameters: { REFRESH_TOKEN: refreshToken },
      ClientId: clientId,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    let type = "";
    let detail = text.slice(0, 250);
    try {
      const parsed = JSON.parse(text) as { __type?: string; message?: string };
      type = parsed.__type ?? "";
      detail = `${type || "error"}: ${parsed.message ?? text}`;
    } catch {
      // Non-JSON response.
    }
    const isAuthFailure =
      (res.status === 400 || res.status === 401) &&
      !/TooManyRequests|LimitExceeded|InternalError|ServiceUnavailable|Throttl/i.test(type);
    if (isAuthFailure) {
      throw new WhoopAppAuthError(
        `WHOOP rejected the saved refresh token (${res.status}: ${detail}). ${SIGN_IN_STEPS}`,
      );
    }
    throw new Error(`WHOOP token refresh failed (${res.status}): ${detail}`);
  }
  const data = JSON.parse(text) as {
    AuthenticationResult?: {
      AccessToken?: string;
      RefreshToken?: string;
      ExpiresIn?: number;
    };
  };
  const auth = data.AuthenticationResult;
  if (!auth?.AccessToken) {
    throw new Error("WHOOP Cognito refresh returned no AccessToken.");
  }
  const claims = decodeJwtClaims(auth.AccessToken);
  const expiresAt = claims.exp ? claims.exp * 1000 : Date.now() + (auth.ExpiresIn ?? 86_400) * 1000;
  return {
    accessToken: auth.AccessToken,
    refreshToken: auth.RefreshToken ?? refreshToken,
    expiresAt,
    clientId: claims.client_id ?? clientId,
  };
}

async function fetchBootstrapUserId(token: AppToken): Promise<number> {
  const claims = decodeJwtClaims(token.accessToken);
  const claimUserId = Number(claims["custom:user_id"]);
  if (Number.isInteger(claimUserId) && claimUserId > 0) return claimUserId;

  const res = await fetch(
    `${API_BASE}/users-service/v2/bootstrap/?accountType=users&apiVersion=7&include=profile`,
    {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: appHeaders(token),
    },
  );
  if (!res.ok) {
    throw new WhoopAppAuthError(`WHOOP refused the token (${res.status}). ${SIGN_IN_STEPS}`);
  }
  const data = (await res.json()) as {
    id?: number;
    user?: { id?: number };
    profile?: { user_id?: number };
  };
  const userId = data.user?.id ?? data.profile?.user_id ?? data.id;
  if (typeof userId !== "number") {
    throw new Error(`WHOOP bootstrap had no user id (keys: ${Object.keys(data).join(", ")}).`);
  }
  return userId;
}

/**
 * Refreshes the saved WHOOP app token under an exclusive lock, persisting the rotated refresh token atomically BEFORE
 * returning. If another process already rotated the token while we waited for the lock, adopts that token unless
 * `force` is set and the token still matches `rejectedAccessToken`.
 */
export async function refreshWhoopAppToken(options?: {
  force?: boolean;
  rejectedAccessToken?: string;
  tokenFile?: string;
  lockFile?: string;
  refreshFn?: (refreshToken: string, clientId: string) => Promise<RefreshResult>;
}): Promise<AppToken> {
  const tokenFile = options?.tokenFile ?? WHOOP_APP_TOKEN_FILE;
  const lockFile = options?.lockFile ?? `${tokenFile}.lock`;
  return withTokenLock(async () => {
    const current = readTokenFile(tokenFile);
    if (!current) {
      throw new WhoopAppAuthError(`No WHOOP app token in ${tokenFile}. ${SIGN_IN_STEPS}`);
    }
    const alreadyRotated =
      options?.rejectedAccessToken !== undefined &&
      current.accessToken !== options.rejectedAccessToken;
    const stillFresh = !options?.force && current.expiresAt - ACCESS_REFRESH_SKEW_MS > Date.now();
    if (alreadyRotated || stillFresh) {
      return current;
    }
    if (!current.refreshToken) {
      throw new WhoopAppAuthError(
        `The WHOOP app token in ${tokenFile} expired at ${new Date(current.expiresAt).toLocaleString()} and has no refresh token. ${SIGN_IN_STEPS}`,
      );
    }

    const clientId =
      current.clientId ?? decodeJwtClaims(current.accessToken).client_id ?? WHOOP_WEB_CLIENT_ID;
    const doRefresh = options?.refreshFn ?? refreshViaCognitoProxy;
    const rotated = await doRefresh(current.refreshToken, clientId);
    const nowIso = new Date().toISOString();
    const updated: AppToken = {
      ...current,
      accessToken: rotated.accessToken,
      refreshToken: rotated.refreshToken,
      expiresAt: rotated.expiresAt,
      clientId: rotated.clientId ?? clientId,
      installationId: current.installationId ?? randomUUID().toUpperCase(),
      refreshedAt: nowIso,
    };
    writeTokenFile(updated, tokenFile);
    return updated;
  }, lockFile);
}

export function getWhoopAppTokenStatus(tokenFile = WHOOP_APP_TOKEN_FILE): WhoopAppTokenStatus {
  const token = readTokenFile(tokenFile);
  if (!token) {
    return {
      exists: false,
      path: tokenFile,
      hasRefreshToken: false,
      accessValid: false,
      canRefresh: false,
    };
  }
  const hasRefreshToken = Boolean(token.refreshToken);
  return {
    exists: true,
    path: tokenFile,
    userId: token.userId,
    clientId: token.clientId ?? decodeJwtClaims(token.accessToken).client_id,
    hasRefreshToken,
    expiresAt: token.expiresAt,
    savedAt: token.savedAt,
    refreshedAt: token.refreshedAt,
    accessValid: token.expiresAt > Date.now(),
    canRefresh: hasRefreshToken,
  };
}

export interface KeepAliveResult {
  action: "refreshed" | "fresh" | "missing" | "no-refresh-token" | "dry-run";
  message: string;
  expiresAt?: number;
}

/** Keeps the rolling refresh token alive by rotating it whenever the access token is older than 12h or near expiry. */
export async function keepAliveWhoopAppToken(options?: {
  force?: boolean;
  dryRun?: boolean;
  maxAgeMs?: number;
  tokenFile?: string;
}): Promise<KeepAliveResult> {
  const tokenFile = options?.tokenFile ?? WHOOP_APP_TOKEN_FILE;
  const maxAgeMs = options?.maxAgeMs ?? KEEPALIVE_MAX_AGE_MS;
  const current = readTokenFile(tokenFile);
  if (!current) {
    return {
      action: "missing",
      message: `No WHOOP app token in ${tokenFile}. ${SIGN_IN_STEPS}`,
    };
  }
  if (!current.refreshToken) {
    return {
      action: "no-refresh-token",
      message: `WHOOP app token in ${tokenFile} has no refresh token (access expires ${new Date(current.expiresAt).toLocaleString()}). ${SIGN_IN_STEPS}`,
      expiresAt: current.expiresAt,
    };
  }
  const lastActivity = Date.parse(current.refreshedAt ?? current.savedAt ?? "") || 0;
  const ageMs = lastActivity ? Date.now() - lastActivity : Number.POSITIVE_INFINITY;
  const due =
    Boolean(options?.force) || current.expiresAt - maxAgeMs <= Date.now() || ageMs >= maxAgeMs;
  if (!due) {
    return {
      action: "fresh",
      message: `WHOOP app token for user ${current.userId} is fresh (access expires ${new Date(current.expiresAt).toLocaleString()}).`,
      expiresAt: current.expiresAt,
    };
  }
  if (options?.dryRun) {
    return {
      action: "dry-run",
      message: `Would rotate WHOOP app refresh token in ${tokenFile} for user ${current.userId} (current access expires ${new Date(current.expiresAt).toLocaleString()}).`,
      expiresAt: current.expiresAt,
    };
  }
  const refreshed = await refreshWhoopAppToken({ force: true, tokenFile });
  return {
    action: "refreshed",
    message: `Rotated WHOOP app token for user ${refreshed.userId}; access expires ${new Date(refreshed.expiresAt).toLocaleString()}.`,
    expiresAt: refreshed.expiresAt,
  };
}

/** Extracts Strain Coach target (0–21 scale) and contributors from `/home-service/v1/deep-dive/strain`. */
export function parseStrainDeepDive(raw: unknown): ParsedStrainDeepDive {
  const sections = ((raw as { sections?: { items?: { type?: string; content?: any }[] }[] })
    ?.sections ?? []) as { items?: { type?: string; content?: any }[] }[];
  const items = sections.flatMap((section) => section.items ?? []);
  const gauge = items.find(
    (item) => item.type === "SCORE_GAUGE" || item.content?.id === "STRAIN_SCORE_GAUGE",
  )?.content;
  const tile = items.find(
    (item) => item.type === "CONTRIBUTORS_TILE" || item.content?.id === "STRAIN_CONTRIBUTORS_TILE",
  )?.content;

  const scaleGauge = (fraction: unknown): number | null =>
    typeof fraction === "number" && Number.isFinite(fraction)
      ? Math.round(fraction * MAX_STRAIN * 10) / 10
      : null;

  const targetValue = scaleGauge(gauge?.score_target);
  const targetLow = scaleGauge(gauge?.lower_optimal_percentage);
  const targetHigh = scaleGauge(gauge?.higher_optimal_percentage);
  const scoreDisplay = Number(gauge?.score_display);

  const metrics: any[] = Array.isArray(tile?.metrics) ? tile.metrics : [];
  const contributor = (iconOrSuffix: string): StrainContributor => {
    const metric = metrics.find(
      (entry) =>
        entry?.icon === iconOrSuffix ||
        (typeof entry?.id === "string" && entry.id.endsWith(iconOrSuffix)),
    );
    if (!metric) return { value: null, baseline: null, trend: null };
    return {
      value: typeof metric.status === "string" ? metric.status : null,
      baseline: typeof metric.status_subtitle === "string" ? metric.status_subtitle : null,
      trend:
        typeof metric.status_type === "string" && metric.status_type !== "NO_DATA"
          ? metric.status_type
          : null,
    };
  };

  return {
    score: Number.isFinite(scoreDisplay) ? scoreDisplay : null,
    target:
      targetValue == null && targetLow == null && targetHigh == null
        ? null
        : { value: targetValue, low: targetLow, high: targetHigh },
    contributors: {
      hrZones1To3: contributor("HR_ZONES_1_3"),
      hrZones4To5: contributor("HR_ZONES_4_5"),
      strengthTime: contributor("STRENGTH_TRAINING_TIME"),
      steps: contributor("STEPS"),
    },
  };
}

export class WhoopAppApi {
  private loaded: AppToken | undefined;

  private constructor() {}

  /** The token is only read when a request is made: stored done chunks need none. */
  static connect(): WhoopAppApi {
    return new WhoopAppApi();
  }

  private async ensureToken(forceRefreshFor?: string): Promise<AppToken> {
    if (forceRefreshFor) {
      this.loaded = await refreshWhoopAppToken({
        force: true,
        rejectedAccessToken: forceRefreshFor,
      });
      return this.loaded;
    }
    if (!this.loaded) {
      const disk = readTokenFile();
      if (!disk) {
        throw new WhoopAppAuthError(
          `No WHOOP app token in ${WHOOP_APP_TOKEN_FILE}. ${SIGN_IN_STEPS}`,
        );
      }
      this.loaded = disk;
    }
    if (this.loaded.expiresAt - ACCESS_REFRESH_SKEW_MS <= Date.now()) {
      if (this.loaded.refreshToken) {
        this.loaded = await refreshWhoopAppToken();
      } else if (this.loaded.expiresAt <= Date.now()) {
        throw new WhoopAppAuthError(
          `The WHOOP app token expired at ${new Date(this.loaded.expiresAt).toLocaleString()} and has no refresh token. ${SIGN_IN_STEPS}`,
        );
      }
    }
    return this.loaded;
  }

  async get<T>(pathname: string, params: Record<string, string | number> = {}): Promise<T> {
    const url = new URL(pathname, API_BASE);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    if (!url.searchParams.has("apiVersion")) url.searchParams.set("apiVersion", "7");

    let retriedAuth = false;
    for (let rateLimitAttempt = 0; ;) {
      const token = await this.ensureToken();
      const res = await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: appHeaders(token),
      });
      if (res.status === 401 && !retriedAuth && token.refreshToken) {
        retriedAuth = true;
        await this.ensureToken(token.accessToken);
        continue;
      }
      if (res.status === 429) {
        const wait =
          Number(res.headers.get("retry-after")) ||
          Number(res.headers.get("x-ratelimit-reset")) ||
          60;
        if (rateLimitAttempt < RATE_LIMIT_RETRIES && wait <= MAX_RATE_LIMIT_WAIT_SECONDS) {
          rateLimitAttempt += 1;
          console.error(`WHOOP app API rate-limited; waiting ${wait}s before retrying.`);
          await Bun.sleep(wait * 1000);
          continue;
        }
      }
      const body = await res.text();
      if (!res.ok) {
        const hint = res.status === 401 ? ` The token was refused. ${SIGN_IN_STEPS}` : "";
        throw new Error(
          `GET ${url.pathname}${url.search} (WHOOP app) failed with ${res.status}: ${body.slice(0, 300)}${hint}`,
        );
      }
      return (body ? JSON.parse(body) : null) as T;
    }
  }

  /** Heart rate in [start, end); WHOOP serves a step of 6, 60, or 600 seconds and a full day per request. */
  async heartRate(
    start: number,
    end: number,
    stepSeconds: 6 | 60 | 600 = 6,
  ): Promise<WhoopHeartRateSample[]> {
    const samples: WhoopHeartRateSample[] = [];
    for (const chunk of utcDayChunks(
      `whoop/app/heart-rate-${stepSeconds}s`,
      start,
      end,
      SETTLE_DAYS,
    )) {
      const response = await cachedJson(chunk, async () => {
        const { userId } = await this.ensureToken();
        return this.get<{ values?: { time: number; data: number | null }[] } | null>(
          `/metrics-service/v1/metrics/user/${userId}`,
          {
            name: "heart_rate",
            start: new Date(chunk.start).toISOString(),
            end: new Date(chunk.end).toISOString(),
            step: stepSeconds,
            order: "t",
          },
        );
      });
      for (const value of response?.values ?? []) {
        if (value.data != null && value.data > 0 && value.time >= start && value.time < end)
          samples.push({ time: value.time, bpm: value.data });
      }
    }
    return samples;
  }

  /** Cycles (sleep onset to sleep onset) overlapping [start, end), newest first, with their workouts. */
  async cycles(start: number, end: number): Promise<WhoopCycleDetails[]> {
    const weeks: WhoopCycleDetails[][] = [];
    for (const week of utcWeekChunks("whoop/app/cycles", start, end, SETTLE_DAYS)) {
      const response = await cachedJson(week, async () => {
        const { userId } = await this.ensureToken();
        return this.get<{ records?: WhoopCycleDetails[] } | null>(
          "/core-details-bff/v0/cycles/details",
          {
            id: userId,
            startTime: new Date(week.start).toISOString(),
            endTime: new Date(week.end).toISOString(),
            limit: 50,
          },
        );
      });
      weeks.push(response?.records ?? []);
    }
    return mergeCycleWeeks(weeks, start, end);
  }

  /** Daily Strain Deep Dive (score gauge, Strain Coach target/optimal band, contributors, cardio activities). */
  async strainDeepDive(date: string): Promise<unknown> {
    return cachedJson(dayChunk("whoop/app/deep-dive-strain", date, SETTLE_DAYS), () =>
      this.get("/home-service/v1/deep-dive/strain", { date }),
    );
  }

  /** Weekly strain graphing cards from the Strain screen. */
  async strainTrends(date: string): Promise<unknown> {
    return cachedJson(dayChunk("whoop/app/strain-trends", date, SETTLE_DAYS), () =>
      this.get("/home-service/v1/deep-dive/strain/trends", { date }),
    );
  }

  /** Full-day landscape Tilt View HR plot with sleep and workout overlays. */
  async tiltView(date: string): Promise<unknown> {
    return cachedJson(dayChunk("whoop/app/tilt-view", date, SETTLE_DAYS), () =>
      this.get("/home-service/v1/tilt-view", { date }),
    );
  }

  /** Per-minute Stress Monitor graph across 24 hours. */
  async stress(date: string): Promise<unknown> {
    return cachedJson(dayChunk("whoop/app/stress", date, SETTLE_DAYS), () =>
      this.get(`/health-service/v2/stress-bff/${date}`),
    );
  }

  /** Daily strain progression trend (week / month / 6-month / 12-month windows ending `endDate`). */
  async dayStrainTrend(endDate: string): Promise<unknown> {
    return cachedJson(dayChunk("whoop/app/trends/DAY_STRAIN", endDate, SETTLE_DAYS), () =>
      this.get("/progression-service/v3/trends/DAY_STRAIN", { endDate }),
    );
  }

  /**
   * Pulls the complete raw WHOOP strain graph dataset over `[start, end]`: per-cycle strain + unscaled raw strain,
   * Strain Coach targets/contributors, workouts, and continuous heart rate (default 6-second step). Every underlying
   * API response is cached through `rawCache` under `data/whoop/app/`.
   */
  async strainGraph(options: {
    start: Date;
    end: Date;
    stepSeconds?: 6 | 60 | 600;
    includeRaw?: boolean;
  }): Promise<StrainGraphResult> {
    const stepSeconds = options.stepSeconds ?? 6;
    const startDateStr = format(options.start, "yyyy-MM-dd");
    const endDateStr = format(options.end, "yyyy-MM-dd");
    const rawCycles = await this.cycles(options.start.getTime(), options.end.getTime());

    const selected = rawCycles
      .map((details) => {
        const window = parseWhoopRange(details.cycle.during);
        const date =
          details.cycle.days.match(/\d{4}-\d{2}-\d{2}/)?.[0] ??
          format(new Date(window.start), "yyyy-MM-dd");
        return { details, date, start: window.start, end: window.end };
      })
      .filter((entry) => entry.date >= startDateStr && entry.date <= endDateStr)
      .toSorted((a, b) => a.start - b.start);

    const hrStart = selected[0]?.start ?? options.start.getTime();
    const hrEnd = Math.min(
      Math.max(...selected.map((entry) => entry.end ?? Date.now()), options.end.getTime()),
      Date.now(),
    );

    const deepDiveByDate: Record<string, unknown> = {};
    const tiltViewByDate: Record<string, unknown> = {};

    const allHeartRate = hrStart < hrEnd ? await this.heartRate(hrStart, hrEnd, stepSeconds) : [];

    for (const entry of selected) {
      deepDiveByDate[entry.date] = await this.strainDeepDive(entry.date);
      if (options.includeRaw) {
        tiltViewByDate[entry.date] = await this.tiltView(entry.date);
      }
    }

    const days: StrainGraphDay[] = selected.map(({ details, date, start, end }) => {
      const cycleEnd = end ?? Date.now();
      const parsedDeepDive = deepDiveByDate[date]
        ? parseStrainDeepDive(deepDiveByDate[date])
        : null;
      const heartRate = allHeartRate.filter(
        (sample) => sample.time >= start && sample.time < cycleEnd,
      );
      const workouts = [...details.workouts]
        .toSorted((a, b) => a.during.localeCompare(b.during))
        .map((workout) => {
          const w = parseWhoopRange(workout.during);
          const v2 = details.v2_activities.find((activity) => activity.id === workout.activity_id);
          return {
            activityId: workout.activity_id,
            type: v2?.translated_type ?? v2?.type ?? `sport ${workout.sport_id}`,
            sportId: workout.sport_id,
            start: new Date(w.start).toISOString(),
            end: w.end == null ? null : new Date(w.end).toISOString(),
            strain: workout.score,
            rawIntensityScore: workout.raw_intensity_score ?? null,
            cumulativeWorkoutIntensity: workout.cumulative_workout_intensity ?? null,
            avgHeartRate: workout.average_heart_rate,
            maxHeartRate: workout.max_heart_rate ?? null,
            kilojoules: workout.kilojoules ?? null,
            zoneDurationsSeconds: workout.zone_durations_v2 ?? null,
          };
        });

      return {
        date,
        cycleId: details.cycle.id,
        start: new Date(start).toISOString(),
        end: end == null ? null : new Date(end).toISOString(),
        dataState: details.cycle.data_state ?? null,
        strain: details.cycle.scaled_strain,
        rawDayStrain: details.cycle.day_strain ?? null,
        kilojoules: details.cycle.day_kilojoules ?? null,
        avgHeartRate: details.cycle.day_avg_heart_rate,
        maxHeartRate: details.cycle.day_max_heart_rate ?? null,
        target: parsedDeepDive?.target ?? null,
        contributors: parsedDeepDive?.contributors ?? null,
        workouts,
        heartRateSampleCount: heartRate.length,
        heartRate,
      };
    });

    const result: StrainGraphResult = {
      range: { start: startDateStr, end: endDateStr, stepSeconds },
      note: "WHOOP's metrics-service only serves heart_rate (step 6, 60, or 600s); there is no native intraday cumulative strain time series. Per-day strain, raw unscaled day_strain, Strain Coach targets/contributors, workouts, and continuous heart_rate samples are included below.",
      days,
    };

    if (options.includeRaw) {
      const [strainTrends, dayStrainTrend] = await Promise.all([
        this.strainTrends(endDateStr),
        this.dayStrainTrend(endDateStr),
      ]);
      result.raw = {
        cycles: selected.map((entry) => entry.details),
        deepDiveByDate,
        strainTrends,
        dayStrainTrend,
        tiltViewByDate,
      };
    }

    return result;
  }
}

/**
 * The cycles in consecutive week pulls (oldest week first) that overlap [start, end), newest first. WHOOP lists only
 * the workouts inside the requested week, so a cycle across a week boundary has some in each week's copy.
 */
export function mergeCycleWeeks(
  weeks: WhoopCycleDetails[][],
  start: number,
  end: number,
): WhoopCycleDetails[] {
  const byId = new Map<number, { details: WhoopCycleDetails; start: number }>();
  for (const details of weeks.flat()) {
    const during = parseWhoopRange(details.cycle.during);
    if (during.start >= end || (during.end ?? Number.POSITIVE_INFINITY) <= start) continue;
    const earlier = byId.get(details.cycle.id)?.details;
    byId.set(details.cycle.id, {
      start: during.start,
      details: earlier
        ? {
            ...details,
            workouts: uniqueBy([...earlier.workouts, ...details.workouts], "activity_id"),
            v2_activities: uniqueBy([...earlier.v2_activities, ...details.v2_activities], "id"),
          }
        : details,
    });
  }
  return [...byId.values()].toSorted((a, b) => b.start - a.start).map((cycle) => cycle.details);
}

function uniqueBy<T, K extends keyof T>(items: T[], key: K): T[] {
  return [...new Map(items.map((item) => [item[key], item])).values()];
}

/** WHOOP ranges look like "['2026-11-16T06:31:34.560Z','2026-11-17T06:08:37.500Z')"; an open cycle has no end. */
export function parseWhoopRange(range: string): { start: number; end: number | null } {
  const [start, end] = [...range.matchAll(/'([^']+)'/g)].map((match) => Date.parse(match[1]!));
  if (start == null || Number.isNaN(start))
    throw new Error(`Unexpected WHOOP time range: ${range}`);
  return { start, end: end == null || Number.isNaN(end) ? null : end };
}

/** Saves an access token (and optional rotating refresh token) to ~/.config/whoop/app_tokens.json. */
export async function saveWhoopAppToken(
  accessToken: string,
  refreshToken?: string,
  options?: { dryRun?: boolean },
): Promise<{ userId: number; expiresAt: number; hasRefreshToken: boolean }> {
  const claims = decodeJwtClaims(accessToken);
  if (!claims.exp) {
    throw new Error(
      "That is not a WHOOP access token (no expiry claim). Copy the `whoop-auth-token` cookie value or run `whoop-pull --app-login`.",
    );
  }
  const existing = readTokenFile();
  const installationId = existing?.installationId ?? randomUUID().toUpperCase();
  const draft: AppToken = {
    accessToken,
    expiresAt: claims.exp * 1000,
    userId: 0,
    refreshToken,
    clientId: claims.client_id ?? WHOOP_WEB_CLIENT_ID,
    installationId,
    savedAt: new Date().toISOString(),
  };
  draft.userId = await fetchBootstrapUserId(draft);
  if (!options?.dryRun) {
    await withTokenLock(async () => {
      writeTokenFile(draft);
    });
  }
  return {
    userId: draft.userId,
    expiresAt: draft.expiresAt,
    hasRefreshToken: Boolean(draft.refreshToken),
  };
}

/** Exchanges a pasted `whoop-auth-refresh-token` cookie immediately so we verify it, rotate it, and persist both tokens. */
export async function saveWhoopAppRefreshToken(
  refreshToken: string,
  options?: { clientId?: string; dryRun?: boolean },
): Promise<{ userId: number; expiresAt: number }> {
  const clientId = options?.clientId ?? WHOOP_WEB_CLIENT_ID;
  if (options?.dryRun) {
    return { userId: 0, expiresAt: 0 };
  }
  return withTokenLock(async () => {
    const rotated = await refreshViaCognitoProxy(refreshToken, clientId);
    const existing = readTokenFile();
    const nowIso = new Date().toISOString();
    const token: AppToken = {
      accessToken: rotated.accessToken,
      refreshToken: rotated.refreshToken,
      expiresAt: rotated.expiresAt,
      userId: 0,
      clientId: rotated.clientId ?? clientId,
      installationId: existing?.installationId ?? randomUUID().toUpperCase(),
      savedAt: nowIso,
      refreshedAt: nowIso,
    };
    token.userId = await fetchBootstrapUserId(token);
    writeTokenFile(token);
    return { userId: token.userId, expiresAt: token.expiresAt };
  });
}

export {
  isWhoopDomain,
  loginWhoopAppInIsolatedBrowser,
  pickWhoopCookies,
  type CapturedBrowserTokens,
  type CdpCookie,
} from "./whoopBrowserLogin";
