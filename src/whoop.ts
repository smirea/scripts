#!/usr/bin/env bun
import { createScript } from "./utils/createScript";

import { format, isValid, parseISO, subDays } from "date-fns";

import env from "./env";
import {
  OUTPUT_FORMATS,
  parseOutputFormat,
  renderCsvRecords,
  renderTableRecords,
  type CsvValue,
  type OutputFormat,
} from "./utils/output";
import {
  addUtcDays,
  buildDailyStatsRowsFromCloud,
  loginWhoopAppInIsolatedBrowser,
  WhoopAppApi,
  type DailyStatsRow,
} from "./whoopApp";

const DEFAULT_DAYS = 7;

const DAILY_STATS_COLUMNS = [
  "date",
  "strain",
  "recovery",
  "RHR",
  "HRV",
  "activities",
  "sleep_start",
  "sleep_duration",
  "sleep_rem",
  "sleep_deep",
  "sleep_light",
  "sleep_efficiency",
  "sleep_performance",
  "sleep_consistency",
] as const;

type DailyStatsColumn = (typeof DAILY_STATS_COLUMNS)[number];

if (import.meta.main) {
  await createScript("whoop-pull")
    .command(
      "$0",
      "Pull WHOOP daily stats, workouts, and strain graph data from A Better Me's Cloudflare cache.",
      (cli) =>
        cli
          .option("days", {
            alias: ["d"],
            type: "number",
            default: DEFAULT_DAYS,
            describe:
              "Number of days to include (ending at --end or today) when --start is omitted",
          })
          .option("start", {
            alias: ["since", "s"],
            type: "string",
            describe: "First day (YYYY-MM-DD or ISO 8601)",
          })
          .option("end", {
            alias: ["until", "e"],
            type: "string",
            describe: "Last day (YYYY-MM-DD or ISO 8601, default today)",
          })
          .option("format", {
            alias: ["f"],
            type: "string",
            choices: OUTPUT_FORMATS,
            default: "table",
            describe: "Output format (defaults to json for --strain-graph)",
          })
          .option("raw", {
            type: "boolean",
            default: false,
            describe:
              "Print full Cloudflare records as JSON (or include verbatim proxied WHOOP BFF payloads with --strain-graph)",
          })
          .option("strain-graph", {
            type: "boolean",
            default: false,
            describe:
              "Pull cached WHOOP strain graph data: per-day strain, raw unscaled day_strain, Strain Coach targets/contributors, workouts, and continuous heart_rate samples",
          })
          .option("step", {
            type: "number",
            choices: [6, 60, 600] as const,
            default: 6 as const,
            describe: "Heart-rate sampling step in seconds for --strain-graph (6, 60, or 600)",
          })
          .option("refresh", {
            type: "boolean",
            default: false,
            describe:
              "Force Cloudflare to re-fetch requested days from WHOOP even when already settled",
          })
          .option("app-status", {
            type: "boolean",
            default: false,
            describe:
              "Print Cloudflare's WHOOP session and cache status (without printing any tokens)",
          })
          .option("app-keepalive", {
            type: "boolean",
            default: false,
            describe:
              "Verify Cloudflare's WHOOP session health and trigger a sync if stale (called daily by cron)",
          })
          .option("app-login", {
            type: "boolean",
            default: false,
            describe:
              "Open an isolated temporary Chrome window on app.whoop.com, capture the access + rotating refresh token cookies, close the window, and push them to Cloudflare",
          })
          .option("app-token", {
            type: "string",
            describe:
              "Push a WHOOP app access token (whoop-auth-token cookie) to Cloudflare; pair with --app-refresh-token or use --app-login for automatic renewal",
          })
          .option("app-refresh-token", {
            type: "string",
            describe:
              "Push a WHOOP app refresh token (whoop-auth-refresh-token cookie on .whoop.com) to Cloudflare, where it rotates automatically",
          })
          .option("app-get", {
            type: "string",
            describe:
              "Proxy one path from WHOOP's app API through Cloudflare and print its JSON, e.g. --app-get '/home-service/v1/deep-dive/strain?date=2026-12-20'",
          })
          .option("dry-run", {
            type: "boolean",
            default: false,
            describe:
              "Preview what --app-login, --app-token, --app-refresh-token, or --app-keepalive would do without opening a browser or changing Cloudflare state",
          })
          .epilogue(
            "Cloudflare (ABM_API_URL) owns the single rotating WHOOP session and caches settled days, workouts, stress curves, and lossless 6-second heart rate in SQLite. No tokens or WHOOP cache files are stored locally. Use --refresh to force Cloudflare to re-fetch settled days, or --app-login if Cloudflare's session ever requires re-authentication.",
          ),
      async (args) => {
        const api = WhoopAppApi.connect({
          apiUrl: env.ABM_API_URL,
          ownerToken: env.ABM_OWNER_TOKEN,
        });

        if (args["app-status"]) {
          const status = await api.status();
          console.log(JSON.stringify(status, null, 2));
          return;
        }

        if (args["app-keepalive"]) {
          const result = await api.keepAlive({
            force: args.refresh,
            dryRun: args["dry-run"],
          });
          console.log(result.message);
          if (result.action === "auth-required") {
            process.exit(1);
          }
          return;
        }

        if (args["app-login"]) {
          if (args["dry-run"]) {
            await loginWhoopAppInIsolatedBrowser({ dryRun: true });
            console.log(
              `Would open an isolated Chrome window on https://app.whoop.com/ and push the captured access + refresh tokens to ${api.baseUrl}/api/whoop/token.`,
            );
            return;
          }
          const captured = await loginWhoopAppInIsolatedBrowser({
            credentials: normalizeOptionalString(env.WHOOP_CREDENTIALS),
          });
          const saved = await api.setToken({
            accessToken: captured.accessToken,
            refreshToken: captured.refreshToken,
            clientId: captured.clientId,
          });
          console.log(
            `Pushed durable WHOOP session to ${api.baseUrl} for user ${saved.userId} (client ${saved.clientId}); access token expires ${new Date(saved.expiresAt).toLocaleString()} and Cloudflare will rotate it automatically.`,
          );
          return;
        }

        const appToken = normalizeOptionalString(args["app-token"]);
        const appRefreshToken = normalizeOptionalString(args["app-refresh-token"]);
        if (args["app-token"] !== undefined && !appToken) {
          throw new Error(
            "--app-token is empty. Run `whoop-pull --app-login` to sign in in an isolated Chrome window and push a self-refreshing session to Cloudflare.",
          );
        }
        if (args["app-refresh-token"] !== undefined && !appRefreshToken) {
          throw new Error(
            "--app-refresh-token is empty. Run `whoop-pull --app-login` or pass the `whoop-auth-refresh-token` cookie value from .whoop.com.",
          );
        }
        if (appToken || appRefreshToken) {
          if (args["dry-run"]) {
            console.log(
              `Would push WHOOP ${appToken && appRefreshToken ? "access + refresh tokens" : appRefreshToken ? "refresh token" : "access token"} to ${api.baseUrl}/api/whoop/token.`,
            );
            return;
          }
          const saved = await api.setToken({
            accessToken: appToken,
            refreshToken: appRefreshToken,
          });
          const suffix = saved.hasRefreshToken
            ? "with a rotating refresh token"
            : "(no refresh token — pass --app-refresh-token or use --app-login for automatic renewal)";
          console.log(
            `Saved WHOOP session on ${api.baseUrl} for user ${saved.userId} ${suffix}; access expires ${new Date(saved.expiresAt).toLocaleString()}.`,
          );
          return;
        }

        if (args["app-get"]) {
          console.log(JSON.stringify(await api.proxyGet(args["app-get"]), null, 2));
          return;
        }

        const { from, to } = resolveDayRange(args.start, args.end, args.days);

        if (args["strain-graph"]) {
          const step = args.step as 6 | 60 | 600;
          const result = await api.strainGraph({
            from,
            to,
            stepSeconds: step,
            refresh: args.refresh,
            includeRaw: args.raw,
          });
          const explicitFormat = process.argv.some(
            (token) => token === "--format" || token === "-f" || token.startsWith("--format="),
          );
          const outputFormat = explicitFormat ? parseOutputFormat(args.format) : "json";
          if (outputFormat === "json") {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          const summaryColumns = [
            "date",
            "strain",
            "raw_day_strain",
            "target",
            "avg_hr",
            "max_hr",
            "kilojoules",
            "steps",
            "workouts",
            "hr_samples",
          ] as const;
          const summaryRows = result.days.map((day) => ({
            date: day.date,
            strain: day.strain == null ? "" : day.strain.toFixed(1),
            raw_day_strain: day.rawDayStrain == null ? "" : day.rawDayStrain.toFixed(6),
            target: day.target?.value == null ? "" : day.target.value.toFixed(1),
            avg_hr: day.avgHeartRate ?? "",
            max_hr: day.maxHeartRate ?? "",
            kilojoules: day.kilojoules == null ? "" : Math.round(day.kilojoules),
            steps: day.contributors?.steps.value ?? "",
            workouts: day.workouts.map((w) => w.type).join(" | "),
            hr_samples: day.heartRateSampleCount,
          }));
          if (outputFormat === "table") {
            renderTableRecords(summaryRows);
          } else {
            process.stdout.write(
              renderCsvRecords(
                summaryRows as Record<(typeof summaryColumns)[number], CsvValue>[],
                summaryColumns,
              ),
            );
          }
          return;
        }

        await api.ensureSynced({ from, to, refresh: args.refresh });
        const [days, activities] = await Promise.all([
          api.days({ from, to }),
          api.activities({ from, to }),
        ]);

        if (args.raw) {
          process.stdout.write(
            `${JSON.stringify({ range: { from, to }, days, activities }, null, 2)}\n`,
          );
          return;
        }

        const rows = buildDailyStatsRowsFromCloud(days, activities);
        renderDailyStatsOutput(rows, parseOutputFormat(args.format));
      },
    )
    .parseAsync();
}

export function renderDailyStatsOutput(rows: DailyStatsRow[], outputFormat: OutputFormat): void {
  if (outputFormat === "table") {
    renderTableRecords(toDailyStatsTableRows(rows));
    return;
  }
  if (outputFormat === "json") {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    renderCsvRecords(rows as Record<DailyStatsColumn, CsvValue>[], DAILY_STATS_COLUMNS),
  );
}

export function toDailyStatsTableRows(
  rows: DailyStatsRow[],
): Record<DailyStatsColumn, string | number>[] {
  return rows.map((row) => ({
    date: row.date,
    strain: row.strain ?? "",
    recovery: row.recovery ?? "",
    RHR: row.RHR ?? "",
    HRV: row.HRV ?? "",
    activities: row.activities.replaceAll("\n", " | "),
    sleep_start: row.sleep_start,
    sleep_duration: row.sleep_duration,
    sleep_rem: row.sleep_rem,
    sleep_deep: row.sleep_deep,
    sleep_light: row.sleep_light,
    sleep_efficiency: row.sleep_efficiency ?? "",
    sleep_performance: row.sleep_performance ?? "",
    sleep_consistency: row.sleep_consistency ?? "",
  }));
}

function resolveDayRange(
  startInput?: string,
  endInput?: string,
  daysInput?: number,
): { from: string; to: string } {
  const days = daysInput ?? DEFAULT_DAYS;
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error("--days must be a positive number.");
  }
  const to = endInput ? parseDayInput(endInput, "end") : format(new Date(), "yyyy-MM-dd");
  const from = startInput
    ? parseDayInput(startInput, "start")
    : addUtcDays(to, -(Math.max(1, Math.floor(days)) - 1));
  if (from > to) {
    throw new Error(`Start date (${from}) must be on or before end date (${to}).`);
  }
  return { from, to };
}

function parseDayInput(value: string, label: string): string {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = parseISO(trimmed);
    if (!isValid(parsed) || format(parsed, "yyyy-MM-dd") !== trimmed) {
      throw new Error(`Invalid ${label} date: ${value}`);
    }
    return trimmed;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${label} date: ${value}`);
  }
  return format(subDays(date, 0), "yyyy-MM-dd");
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}
