import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultMaxBooted,
  drivenRecently,
  isActiveDeviceProcess,
  lastRunnerActivityMs,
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
