import { describe, expect, test } from "bun:test";

import { defaultMaxBooted } from "./simulators";

const GiB = 1024 ** 3;

describe("defaultMaxBooted", () => {
  test("computes ceil((RAM_GiB - 8) / 8) with a minimum of 1 simulator", () => {
    expect(defaultMaxBooted(8 * GiB)).toBe(1);
    expect(defaultMaxBooted(16 * GiB)).toBe(1);
    expect(defaultMaxBooted(24 * GiB)).toBe(2);
    expect(defaultMaxBooted(32 * GiB)).toBe(3);
    expect(defaultMaxBooted(36 * GiB)).toBe(4);
    expect(defaultMaxBooted(64 * GiB)).toBe(7);
    expect(defaultMaxBooted(128 * GiB)).toBe(15);
  });
});
