import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultMaxBooted,
  drivenRecently,
  isActiveDeviceProcess,
  lastRunnerActivityMs,
  selectExistingSimulator,
  selectSimulatorSpec,
  type Device,
  type SimulatorRuntime,
} from "./simulators";

const GiB = 1024 ** 3;
const UDID = "24B7FE53-4163-4E6E-95E1-47573C1C50BD";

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

describe("isActiveDeviceProcess", () => {
  test("ignores simulator-internal processes and idle agent-device helpers while keeping active builds and simctl calls", () => {
    expect(
      isActiveDeviceProcess(
        `/Users/stefan/Library/Developer/CoreSimulator/Devices/${UDID}/data/Containers/App.app/SpeakEasy`,
        UDID,
      ),
    ).toBe(false);
    expect(
      isActiveDeviceProcess(
        `/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test-without-building -only-testing AgentDeviceRunnerUITests/RunnerTests/testCommand -destination platform=iOS Simulator,id=${UDID}`,
        UDID,
      ),
    ).toBe(false);
    expect(
      isActiveDeviceProcess(
        `/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl spawn ${UDID} /Users/stefan/.agent-device/snapshot-source/abc/snapshot-bridge serve /tmp/snapshot.sock`,
        UDID,
      ),
    ).toBe(false);
    expect(
      isActiveDeviceProcess(
        `/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -project App.xcodeproj -destination platform=iOS Simulator,id=${UDID} build`,
        UDID,
      ),
    ).toBe(true);
    expect(isActiveDeviceProcess(`xcrun simctl install ${UDID} App.app`, UDID)).toBe(true);
  });
});

describe("lastRunnerActivityMs", () => {
  test("returns the last runner command or startup timestamp and ignores IDLE_KEEPALIVE heartbeats", () => {
    const log = [
      `    /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -destination "platform=iOS Simulator,id=${UDID}"`,
      "2026-12-22 14:28:02.841638-0600 AgentDeviceRunnerUITests-Runner[61598:1] [Default] Running tests...",
      "2026-12-22 14:29:33.128478-0600 AgentDeviceRunnerUITests-Runner[61598:1] AGENT_DEVICE_RUNNER_COMMAND_COMPLETED command=snapshot commandId=runner-1 ok=1",
      "2026-12-23 08:02:07.271026-0600 AgentDeviceRunnerUITests-Runner[61598:1] AGENT_DEVICE_RUNNER_IDLE_KEEPALIVE",
    ].join("\n");
    expect(lastRunnerActivityMs(log)).toBe(Date.parse("2026-12-22T14:29:33.128478-06:00"));
  });
});

describe("drivenRecently", () => {
  test("treats a simulator whose runner.log only writes IDLE_KEEPALIVE as idle, and one with recent commands or request records as active", () => {
    const root = mkdtempSync(join(tmpdir(), "simulators-test-"));
    try {
      const nowMs = Date.parse("2026-12-23T08:15:00-06:00");
      const sessionDir = join(root, "t3-stale");
      const recordsDir = join(sessionDir, "request-records");
      mkdirSync(recordsDir, { recursive: true });

      const runnerLog = join(sessionDir, "runner.log");
      writeFileSync(
        runnerLog,
        [
          `xcodebuild -destination "platform=iOS Simulator,id=${UDID}"`,
          "2026-12-22 14:29:33.128478-0600 AgentDeviceRunnerUITests-Runner[1:1] AGENT_DEVICE_RUNNER_COMMAND_COMPLETED command=snapshot ok=1",
          "2026-12-23 08:14:07.000000-0600 AgentDeviceRunnerUITests-Runner[1:1] AGENT_DEVICE_RUNNER_IDLE_KEEPALIVE",
        ].join("\n"),
      );
      utimesSync(runnerLog, new Date(nowMs), new Date(nowMs));

      const oldRecord = join(recordsDir, "old.ndjson");
      writeFileSync(oldRecord, `{"deviceId":"${UDID}"}\n`);
      const oldDate = new Date(Date.parse("2026-12-22T14:29:00-06:00"));
      utimesSync(oldRecord, oldDate, oldDate);

      expect(drivenRecently(UDID, { sessionsDir: root, nowMs })).toBe(false);

      // A recent runner command marks the simulator active even without a new request-record file.
      writeFileSync(
        runnerLog,
        [
          `xcodebuild -destination "platform=iOS Simulator,id=${UDID}"`,
          "2026-12-23 08:10:00.000000-0600 AgentDeviceRunnerUITests-Runner[1:1] AGENT_DEVICE_RUNNER_COMMAND_COMPLETED command=appState ok=1",
          "2026-12-23 08:14:07.000000-0600 AgentDeviceRunnerUITests-Runner[1:1] AGENT_DEVICE_RUNNER_IDLE_KEEPALIVE",
        ].join("\n"),
      );
      utimesSync(runnerLog, new Date(nowMs), new Date(nowMs));
      expect(drivenRecently(UDID, { sessionsDir: root, nowMs })).toBe(true);

      // A recent request record also marks the simulator active even when runner.log has no recent command.
      writeFileSync(
        runnerLog,
        [
          `xcodebuild -destination "platform=iOS Simulator,id=${UDID}"`,
          "2026-12-22 14:29:33.128478-0600 AgentDeviceRunnerUITests-Runner[1:1] AGENT_DEVICE_RUNNER_COMMAND_COMPLETED command=snapshot ok=1",
        ].join("\n"),
      );
      utimesSync(runnerLog, oldDate, oldDate);
      const recentRecord = join(recordsDir, "recent.ndjson");
      writeFileSync(recentRecord, '{"phase":"request_start","command":"press"}\n');
      utimesSync(recentRecord, new Date(nowMs), new Date(nowMs));
      expect(drivenRecently(UDID, { sessionsDir: root, nowMs })).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const STANDARD_27_2: SimulatorRuntime = {
  identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  version: "27.2",
  buildversion: "24B8117",
  name: "iOS 27.2",
  platform: "iOS",
  isAvailable: true,
  supportedDeviceTypes: [
    { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", name: "iPhone 18 Pro" },
    {
      identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max",
      name: "iPhone 18 Pro Max",
    },
    { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", name: "iPhone 17 Pro" },
  ],
};

const DUO_27_2: SimulatorRuntime = {
  identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4",
  version: "27.2",
  buildversion: "24B91016s",
  name: "iOS 27.2",
  platform: "iOS",
  isAvailable: true,
  supportedDeviceTypes: [
    { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo", name: "iPhone Duo" },
  ],
};

describe("selectSimulatorSpec", () => {
  test("selects the newest iPhone Pro regardless of runtime order and resolves explicit models across sibling runtimes", () => {
    // Reproducing the iOS 27.2 + iOS 27.2-iPhone19-4 tie: default always picks iPhone 18 Pro, never iPhone Duo.
    expect(selectSimulatorSpec([STANDARD_27_2, DUO_27_2])).toEqual({
      runtime: STANDARD_27_2,
      type: STANDARD_27_2.supportedDeviceTypes[0],
    });
    expect(selectSimulatorSpec([DUO_27_2, STANDARD_27_2])).toEqual({
      runtime: STANDARD_27_2,
      type: STANDARD_27_2.supportedDeviceTypes[0],
    });
    expect(selectSimulatorSpec([STANDARD_27_2, DUO_27_2], { model: "iPhone Duo" })).toEqual({
      runtime: DUO_27_2,
      type: DUO_27_2.supportedDeviceTypes[0],
    });
    expect(selectSimulatorSpec([STANDARD_27_2, DUO_27_2], { model: "iPhone 17 Pro" })).toEqual({
      runtime: STANDARD_27_2,
      type: STANDARD_27_2.supportedDeviceTypes[2],
    });
  });

  test("refuses to guess when no iPhone Pro exists or when multiple runtimes tie on the same version", () => {
    expect(() => selectSimulatorSpec([DUO_27_2])).toThrow(/iPhone <N> Pro/);

    const beta27_2: SimulatorRuntime = {
      ...STANDARD_27_2,
      identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2-beta",
      buildversion: "24B9999",
    };
    expect(() => selectSimulatorSpec([STANDARD_27_2, beta27_2])).toThrow(
      /Multiple iOS 27\.2 runtimes/,
    );
    expect(() =>
      selectSimulatorSpec([STANDARD_27_2, beta27_2], { model: "iPhone 18 Pro" }),
    ).toThrow(/Multiple iOS 27\.2 runtimes/);

    // Passing --runtime disambiguates a tied runtime version.
    expect(selectSimulatorSpec([STANDARD_27_2, beta27_2], { runtime: "iOS-27-2-beta" })).toEqual({
      runtime: beta27_2,
      type: beta27_2.supportedDeviceTypes[0],
    });
  });
});

describe("selectExistingSimulator", () => {
  const baseDevice: Device = {
    name: "wt-1",
    udid: UDID,
    state: "Shutdown",
    isAvailable: true,
    deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
    dataPath: "/tmp/sim-1",
    runtime: DUO_27_2.identifier,
  };

  test("rejects duplicate matching simulators, unavailable simulators, and model or runtime mismatches instead of guessing", () => {
    const second: Device = { ...baseDevice, udid: "SECOND-UDID" };
    expect(() =>
      selectExistingSimulator([baseDevice, second], {
        name: "wt-1",
        worktree: "/tmp/wt-1",
        isTakenByOther: () => false,
      }),
    ).toThrow(/Multiple simulators match "wt-1"/);

    expect(() =>
      selectExistingSimulator([{ ...baseDevice, isAvailable: false }], {
        name: "wt-1",
        worktree: "/tmp/wt-1",
        isTakenByOther: () => false,
      }),
    ).toThrow(/is unavailable/);

    expect(() =>
      selectExistingSimulator([baseDevice], {
        name: "wt-1",
        worktree: "/tmp/wt-1",
        isTakenByOther: () => false,
        expectedSpec: { runtime: STANDARD_27_2, type: STANDARD_27_2.supportedDeviceTypes[0] },
        requestedModel: "iPhone 18 Pro",
      }),
    ).toThrow(/not "iPhone 18 Pro"/);

    expect(() =>
      selectExistingSimulator([baseDevice], {
        name: "wt-1",
        worktree: "/tmp/wt-1",
        isTakenByOther: () => false,
        expectedSpec: { runtime: STANDARD_27_2, type: STANDARD_27_2.supportedDeviceTypes[0] },
        requestedRuntime: STANDARD_27_2.identifier,
      }),
    ).toThrow(/uses com\.apple\.CoreSimulator\.SimRuntime\.iOS-27-2-iPhone19-4/);

    // Matching explicit model and runtime succeeds.
    expect(
      selectExistingSimulator([baseDevice], {
        name: "wt-1",
        worktree: "/tmp/wt-1",
        isTakenByOther: () => false,
        expectedSpec: { runtime: DUO_27_2, type: DUO_27_2.supportedDeviceTypes[0] },
        requestedModel: "iPhone Duo",
        requestedRuntime: "iOS-27-2-iPhone19-4",
      }),
    ).toEqual({ name: "wt-1", existing: baseDevice });
  });
});
