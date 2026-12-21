import { expect, test } from "bun:test";

import {
  buildDailyStatsRowsFromCloud,
  pickWhoopCookies,
  splitDayRange,
  WhoopAppApi,
  WhoopCloudAuthError,
  type StrainGraphResult,
  type WhoopActivityRecord,
  type WhoopDayRecord,
} from "./whoopApp";

const fakeJwt = (payload: Record<string, unknown>) =>
  `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

test("browser cookie capture requires both WHOOP tokens and ignores lookalike domains", () => {
  const access = fakeJwt({ exp: 2_000_000_000, client_id: "37365lrcda1js3fapqfe2n40eh" });
  const refresh = "r".repeat(60);

  expect(
    pickWhoopCookies([
      { name: "whoop-auth-token", value: access, domain: "evilwhoop.com" },
      { name: "whoop-auth-refresh-token", value: refresh, domain: ".evilwhoop.com" },
    ]),
  ).toBeNull();

  expect(
    pickWhoopCookies([{ name: "whoop-auth-token", value: access, domain: ".whoop.com" }]),
  ).toBeNull();

  expect(
    pickWhoopCookies([
      { name: "whoop-auth-token", value: access, domain: "id.whoop.com" },
      {
        name: "whoop-auth-refresh-token",
        value: encodeURIComponent(refresh),
        domain: ".whoop.com",
      },
    ]),
  ).toEqual({
    accessToken: access,
    refreshToken: refresh,
    clientId: "37365lrcda1js3fapqfe2n40eh",
  });
});

test("splitDayRange partitions inclusive day ranges cleanly without overlap or gaps", () => {
  expect(splitDayRange("2026-12-01", "2026-12-07", 14)).toEqual([
    { from: "2026-12-01", to: "2026-12-07" },
  ]);
  expect(splitDayRange("2026-12-01", "2026-12-30", 14)).toEqual([
    { from: "2026-12-01", to: "2026-12-14" },
    { from: "2026-12-15", to: "2026-12-28" },
    { from: "2026-12-29", to: "2026-12-30" },
  ]);
  expect(() => splitDayRange("2026-12-10", "2026-12-05", 14)).toThrow();
});

test("strainGraph syncs remaining batches and splits 6s reads across 14-day chunks", async () => {
  const requests: string[] = [];
  const fetchMock = async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    requests.push(`${url.pathname}${url.search}`);

    if (url.pathname === "/api/whoop/sync") {
      const from = url.searchParams.get("from");
      if (from === "2026-12-01" && url.searchParams.get("to") === "2026-12-20") {
        return Response.json({
          status: "synced",
          days: ["2026-12-07", "2026-12-20"],
          fetchedDays: ["2026-12-07"],
          remainingDays: ["2026-12-01", "2026-12-06"],
          activities: 0,
          syncedAt: "2026-12-21T00:00:00Z",
        });
      }
      return Response.json({
        status: "synced",
        days: ["2026-12-01", "2026-12-06"],
        fetchedDays: ["2026-12-01"],
        remainingDays: [],
        activities: 0,
        syncedAt: "2026-12-21T00:00:01Z",
      });
    }

    if (url.pathname === "/api/whoop-strain-graph") {
      const chunkFrom = url.searchParams.get("from")!;
      const chunkTo = url.searchParams.get("to")!;
      const body: StrainGraphResult = {
        range: { start: chunkFrom, end: chunkTo, stepSeconds: 6 },
        note: "cached",
        days: [
          {
            date: chunkFrom,
            cycleId: 1,
            start: `${chunkFrom}T06:00:00Z`,
            end: `${chunkFrom}T22:00:00Z`,
            dataState: "complete",
            settled: true,
            strain: 11.2,
            rawDayStrain: 0.123,
            kilojoules: 9000,
            avgHeartRate: 72,
            maxHeartRate: 155,
            recoveryScore: 80,
            restingHeartRate: 54,
            hrvMs: 75,
            target: null,
            contributors: null,
            workouts: [],
            heartRateSampleCount: 1,
            heartRate: [{ time: Date.parse(`${chunkFrom}T12:00:00Z`), bpm: 72 }],
          },
        ],
      };
      return Response.json(body);
    }

    return new Response("not found", { status: 404 });
  };

  const api = WhoopAppApi.connect({
    apiUrl: "https://a-better-me.stf.lol",
    ownerToken: "secret-owner-token",
    fetchFn: fetchMock,
  });

  const graph = await api.strainGraph({
    from: "2026-12-01",
    to: "2026-12-20",
    stepSeconds: 6,
    timeZone: "America/Chicago",
  });

  expect(requests).toEqual([
    "/api/whoop/sync?from=2026-12-01&to=2026-12-20&tz=America%2FChicago",
    "/api/whoop/sync?from=2026-12-01&to=2026-12-06&tz=America%2FChicago",
    "/api/whoop-strain-graph?from=2026-12-01&to=2026-12-14&step=6&tz=America%2FChicago",
    "/api/whoop-strain-graph?from=2026-12-15&to=2026-12-20&step=6&tz=America%2FChicago",
  ]);
  expect(graph.days.map((d) => d.date)).toEqual(["2026-12-01", "2026-12-15"]);
});

test("ensureSynced surfaces WhoopCloudAuthError when Cloudflare requires sign-in", async () => {
  const api = WhoopAppApi.connect({
    apiUrl: "https://a-better-me.stf.lol",
    ownerToken: "secret-owner-token",
    fetchFn: async () =>
      Response.json({ status: "auth_required", reason: "refresh token expired" }),
  });

  await expect(
    api.ensureSynced({ from: "2026-12-20", to: "2026-12-21", timeZone: "America/Chicago" }),
  ).rejects.toThrow(WhoopCloudAuthError);
});

test("buildDailyStatsRowsFromCloud maps Cloudflare WHOOP rows and workouts into daily summaries", () => {
  const days: WhoopDayRecord[] = [
    {
      id: "2026-12-20",
      cycleId: -200,
      startedAt: "2026-12-20T05:30:00Z",
      endedAt: "2026-12-21T05:15:00Z",
      dataState: "complete",
      timezoneOffset: "-06:00",
      strain: 13.45,
      rawDayStrain: 0.21,
      strainTarget: 12.5,
      strainTargetLow: 10.5,
      strainTargetHigh: 14.5,
      kilojoules: 10200,
      avgHeartRate: 74,
      maxHeartRate: 168,
      recoveryScore: 82,
      restingHeartRate: 53,
      hrvMs: 78.4,
      spo2Avg: 97.5,
      skinTempC: 33.4,
      respiratoryRate: 14.8,
      sleepScore: 91,
      sleepStartAt: "2026-12-20T05:30:00Z",
      sleepEndAt: "2026-12-20T13:30:00Z",
      sleepSeconds: 7 * 3600 + 30 * 60,
      deepSeconds: 95 * 60,
      lightSeconds: 245 * 60,
      remSeconds: 110 * 60,
      awakeSeconds: 30 * 60,
      sleepEfficiency: 93.8,
      sleepConsistency: 88,
      sleepNeedSeconds: 8 * 3600,
      sleepDebtSeconds: 15 * 60,
      steps: 12345,
      contributors: null,
      syncedAt: "2026-12-21T06:00:00Z",
      settled: false,
      stressSeries: [],
      heartRateSeries: [],
    },
  ];
  const activities: WhoopActivityRecord[] = [
    {
      id: "w-2",
      cycleId: -200,
      day: "2026-12-20",
      name: "Strength Trainer",
      activityType: "weightlifting",
      sportId: 45,
      startedAt: "2026-12-20T22:00:00Z",
      endedAt: "2026-12-20T23:00:00Z",
      durationSeconds: 3600,
      strain: 10.2,
      rawIntensityScore: null,
      cumulativeWorkoutIntensity: null,
      calories: 410,
      kilojoules: 1715,
      averageHeartRate: 121,
      maxHeartRate: 158,
      zoneDurations: null,
      heartRateSeries: [],
    },
    {
      id: "w-1",
      cycleId: -200,
      day: "2026-12-20",
      name: "Walking",
      activityType: "walking",
      sportId: 63,
      startedAt: "2026-12-20T15:00:00Z",
      endedAt: "2026-12-20T15:45:00Z",
      durationSeconds: 2700,
      strain: 5.4,
      rawIntensityScore: null,
      cumulativeWorkoutIntensity: null,
      calories: 180,
      kilojoules: 753,
      averageHeartRate: 102,
      maxHeartRate: 118,
      zoneDurations: null,
      heartRateSeries: [],
    },
  ];

  const rows = buildDailyStatsRowsFromCloud(days, activities);
  expect(rows).toEqual([
    {
      date: "2026-12-20",
      strain: 13,
      recovery: 82,
      RHR: 53,
      HRV: 78,
      activities:
        "Walking: 5.4 strain at 09:00 for 45m\nStrength Trainer: 10 strain at 16:00 for 1h",
      sleep_start: "23:30",
      sleep_duration: "7h 30m",
      sleep_rem: "1h 50m",
      sleep_deep: "1h 35m",
      sleep_light: "4h 5m",
      sleep_efficiency: 94,
      sleep_performance: 91,
      sleep_consistency: 88,
    },
  ]);
});
