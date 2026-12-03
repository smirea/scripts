import { afterEach, expect, setSystemTime, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";

import { RAW_DATA_DIR, cachedJson, dayChunk } from "./rawCache";

const dataset = `zz-test-${process.pid}`;

afterEach(() => {
  setSystemTime();
  rmSync(path.join(RAW_DATA_DIR, dataset), { recursive: true, force: true });
});

test("a chunk is pulled again on every run until a pull happens after its period settled", async () => {
  const chunk = dayChunk(dataset, "2026-11-28", 2);
  let pulls = 0;
  const run = () => cachedJson(chunk, async () => ++pulls);

  setSystemTime(new Date(2026, 10, 30, 23, 59));
  expect(await run()).toBe(1);
  expect(await run()).toBe(2);

  setSystemTime(new Date(2026, 11, 1, 0, 0));
  expect(await run()).toBe(3);
  expect(await run()).toBe(3);
});
