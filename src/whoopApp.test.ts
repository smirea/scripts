import { expect, test } from "bun:test";

import { mergeCycleWeeks, type WhoopCycleDetails } from "./whoopApp";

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
