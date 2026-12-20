import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  mergeCycleWeeks,
  parseStrainDeepDive,
  pickWhoopCookies,
  refreshWhoopAppToken,
  type AppToken,
  type WhoopCycleDetails,
} from "./whoopApp";

const cycle = (workouts: string[]): WhoopCycleDetails => ({
  cycle: {
    id: 1,
    during: "['2026-12-06T04:44:04.690Z','2026-12-07T05:44:07.490Z')",
    days: "['2026-12-06','2026-12-07')",
    scaled_strain: 8.8,
    day_avg_heart_rate: 80,
  },
  workouts: workouts.map((id) => ({
    during: "['2026-12-06T19:26:43.000Z','2026-12-06T20:26:43.000Z')",
    sport_id: -1,
    activity_id: id,
    score: 8,
    average_heart_rate: 129,
  })),
  v2_activities: workouts.map((id) => ({ id, translated_type: "Activity" })),
});

const fakeJwt = (payload: Record<string, unknown>) =>
  `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

test("a cycle across a week boundary keeps the workouts from both weeks' copies", () => {
  // WHOOP lists only the workouts inside the requested week, so each copy of the cycle has a different set.
  const [merged] = mergeCycleWeeks(
    [[cycle(["sunday"])], [cycle(["monday"])]],
    Date.parse("2026-12-03T06:00Z"),
    Date.parse("2026-12-10T06:00Z"),
  );
  expect(merged!.workouts.map((workout) => workout.activity_id).toSorted()).toEqual([
    "monday",
    "sunday",
  ]);
  expect(merged!.v2_activities.map((activity) => activity.id).toSorted()).toEqual([
    "monday",
    "sunday",
  ]);
});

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

test("refreshing persists the rotated refresh token and concurrent callers reuse it without double-spending", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "whoop-token-test-"));
  const tokenFile = path.join(dir, "app_tokens.json");
  try {
    const initial: AppToken = {
      accessToken: fakeJwt({ exp: 1, client_id: "37365lrcda1js3fapqfe2n40eh" }),
      refreshToken: "refresh-v1",
      expiresAt: Date.now() - 1000,
      userId: 42,
      clientId: "37365lrcda1js3fapqfe2n40eh",
    };
    writeFileSync(tokenFile, JSON.stringify(initial), { mode: 0o600 });

    let calls = 0;
    const refreshFn = async (rt: string, clientId: string) => {
      calls += 1;
      expect(rt).toBe("refresh-v1");
      expect(clientId).toBe("37365lrcda1js3fapqfe2n40eh");
      return {
        accessToken: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 86_400, client_id: clientId }),
        refreshToken: "refresh-v2",
        expiresAt: Date.now() + 86_400_000,
        clientId,
      };
    };

    const [first, second] = await Promise.all([
      refreshWhoopAppToken({ tokenFile, refreshFn }),
      refreshWhoopAppToken({ tokenFile, refreshFn }),
    ]);

    expect(calls).toBe(1);
    expect(first.refreshToken).toBe("refresh-v2");
    expect(second.refreshToken).toBe("refresh-v2");
    const saved = JSON.parse(readFileSync(tokenFile, "utf8")) as AppToken;
    expect(saved.refreshToken).toBe("refresh-v2");
    expect(saved.accessToken).toBe(first.accessToken);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("strain deep-dive scales 0..1 gauge fractions to WHOOP's 0..21 strain scale", () => {
  const parsed = parseStrainDeepDive({
    sections: [
      {
        items: [
          {
            type: "SCORE_GAUGE",
            content: {
              id: "STRAIN_SCORE_GAUGE",
              score_display: "8.1",
              score_target: 10 / 21,
              lower_optimal_percentage: 8 / 21,
              higher_optimal_percentage: 12 / 21,
            },
          },
          {
            type: "CONTRIBUTORS_TILE",
            content: {
              id: "STRAIN_CONTRIBUTORS_TILE",
              metrics: [
                {
                  id: "CONTRIBUTORS_TILE_HR_ZONES_1_3",
                  icon: "HR_ZONES_1_3",
                  status: "0:03",
                  status_subtitle: "0:08",
                  status_type: "LOWER_NEGATIVE",
                },
                {
                  id: "CONTRIBUTORS_TILE_STEPS",
                  icon: "STEPS",
                  status: "19,558",
                  status_subtitle: "7,536",
                  status_type: "HIGHER_POSITIVE",
                },
              ],
            },
          },
        ],
      },
    ],
  });

  expect(parsed.score).toBe(8.1);
  expect(parsed.target).toEqual({ value: 10, low: 8, high: 12 });
  expect(parsed.contributors.hrZones1To3).toEqual({
    value: "0:03",
    baseline: "0:08",
    trend: "LOWER_NEGATIVE",
  });
  expect(parsed.contributors.steps).toEqual({
    value: "19,558",
    baseline: "7,536",
    trend: "HIGHER_POSITIVE",
  });
});
