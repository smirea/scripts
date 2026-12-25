import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, totalmem } from "node:os";
import { basename, join } from "node:path";

import { type Checkout, run } from "./shell";

export type Device = {
  name: string;
  udid: string;
  state: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
  lastUsedAt?: string;
  lastBootedAt?: string;
  dataPath: string;
  runtime: string;
};
export type SimulatorDeviceType = {
  identifier: string;
  name: string;
};
export type SimulatorRuntime = {
  identifier: string;
  version: string;
  buildversion?: string;
  name?: string;
  platform: string;
  isAvailable: boolean;
  supportedDeviceTypes: SimulatorDeviceType[];
};
export type SimulatorSpec = {
  runtime: SimulatorRuntime;
  type: SimulatorDeviceType;
};
export type Claim = { worktree: string; lastUsed: number };

export const CLAIM_FILE = "agent-simulator-claim";
// Written by the per-repo scripts this replaced; read so their simulators still count as claimed.
const LEGACY_CLAIM_FILES = ["procrastimate-worktree", "a-better-me-worktree"];

export const CPU_LIMIT = 70;
export function defaultMaxBooted(totalMemBytes = totalmem()): number {
  const ramGb = totalMemBytes / 1024 ** 3;
  return Math.max(1, Math.ceil((ramGb - 8) / 8));
}
export const MAX_BOOTED = Number(process.env.AGENT_SIMULATOR_MAX_BOOTED ?? defaultMaxBooted());
// Short enough that the wait plus an incremental build fits an agent's 600-second tool limit.
const WAIT_MS = 3 * 60_000;
const IDLE_MS = 15 * 60_000;

const simctl = (...args: string[]) => run(["xcrun", "simctl", ...args]);

let simctlFound: boolean | undefined;
/** A Mac with only the command line tools has no `simctl`, so it has no simulators to list, stop or delete. */
const hasSimctl = () => (simctlFound ??= spawnSync("xcrun", ["--find", "simctl"]).status === 0);

export function devices(): Device[] {
  if (!hasSimctl()) return [];
  const { devices } = JSON.parse(simctl("list", "devices", "--json")) as {
    devices: Record<string, Omit<Device, "runtime">[]>;
  };
  return Object.entries(devices).flatMap(([runtime, list]) =>
    list.map((device) => ({ ...device, runtime })),
  );
}

const isPhone = (device: Device) => device.runtime.includes("SimRuntime.iOS");

export function owner(device: Pick<Device, "dataPath">): Claim | undefined {
  const claims = [CLAIM_FILE, ...LEGACY_CLAIM_FILES]
    .map((name) => join(device.dataPath, name))
    .filter((file) => existsSync(file))
    .map((file) => ({
      worktree: readFileSync(file, "utf8").trim(),
      lastUsed: statSync(file).mtimeMs,
    }));
  return claims.sort((a, b) => b.lastUsed - a.lastUsed)[0];
}

/** Rewrites the claim on every use, so its mtime is the simulator's last use. */
export function claim(device: Pick<Device, "dataPath">, worktree: string) {
  mkdirSync(device.dataPath, { recursive: true });
  writeFileSync(join(device.dataPath, CLAIM_FILE), worktree);
  for (const name of LEGACY_CLAIM_FILES)
    if (existsSync(join(device.dataPath, name))) unlinkSync(join(device.dataPath, name));
}

const namedFor = (worktree: string) =>
  new RegExp(`^${RegExp.escape(simulatorName(worktree))}(-[\\w]+)?$`);

/** The simulators a worktree owns: claimed by it, or unclaimed and named after its directory (`<dir>`, `<dir>-<n>`). */
export function ownedBy(worktree: string, all = devices()): Device[] {
  return all.filter((device) => {
    if (!isPhone(device)) return false;
    const claimed = owner(device);
    return claimed ? claimed.worktree === worktree : namedFor(worktree).test(device.name);
  });
}

function unclaim(device: Device) {
  for (const name of [CLAIM_FILE, ...LEGACY_CLAIM_FILES])
    if (existsSync(join(device.dataPath, name))) unlinkSync(join(device.dataPath, name));
}

const AGENT_DEVICE_STATE_DIR = join(homedir(), ".t3/userdata/device/agent-device");
const SESSIONS = join(AGENT_DEVICE_STATE_DIR, "sessions");
const AGENT_DEVICE_TOOLS = join(homedir(), ".t3/tools/agent-device");

// Matches NSLog / xcodebuild timestamps like `2026-12-23 08:09:21.052485-0600`.
const RUNNER_ACTIVITY_LINE =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(\d{2})\b.*(?:AGENT_DEVICE_RUNNER_COMMAND_|Running tests\.\.\.)/;

/** Last real command or startup timestamp in an agent-device `runner.log`, ignoring `IDLE_KEEPALIVE` heartbeats. */
export function lastRunnerActivityMs(log: string): number | undefined {
  let latest: number | undefined;
  for (const line of log.split("\n")) {
    const match = RUNNER_ACTIVITY_LINE.exec(line);
    if (!match) continue;
    const [, date, time, tzHour, tzMin] = match;
    const ms = Date.parse(`${date}T${time}${tzHour}:${tzMin}`);
    if (!Number.isNaN(ms)) latest = ms;
  }
  return latest;
}

/** True when a `ps` command line is an active external process using `udid` (not CoreSimulator internals or an idle agent-device runner). */
export function isActiveDeviceProcess(command: string, udid: string): boolean {
  if (!command.includes(udid)) return false;
  if (command.includes("/CoreSimulator/")) return false;
  // Idle agent-device runners stay alive between commands; real agent-device activity is checked via drivenRecently().
  if (command.includes("AgentDeviceRunnerUITests") || command.includes("/.agent-device/")) {
    return false;
  }
  return true;
}

/** agent-device, which T3's `device_open` drives through, logs real commands in `request-records/` and `runner.log`. */
export function drivenRecently(
  udid: string,
  { sessionsDir = SESSIONS, nowMs = Date.now(), idleMs = IDLE_MS } = {},
): boolean {
  if (!existsSync(sessionsDir)) return false;
  const cutoff = nowMs - idleMs;
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(sessionsDir, entry.name);
    const runnerLog = join(dir, "runner.log");
    let runnerText: string | undefined;
    const readRunnerLog = () =>
      (runnerText ??= existsSync(runnerLog) ? readFileSync(runnerLog, "utf8") : "");

    const recordsDir = join(dir, "request-records");
    if (existsSync(recordsDir)) {
      for (const file of readdirSync(recordsDir)) {
        const recordPath = join(recordsDir, file);
        const stat = statSync(recordPath, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.mtimeMs < cutoff) continue;
        if (readFileSync(recordPath, "utf8").includes(udid) || readRunnerLog().includes(udid)) {
          return true;
        }
      }
    }

    const runnerStat = statSync(runnerLog, { throwIfNoEntry: false });
    if (runnerStat?.isFile() && runnerStat.mtimeMs >= cutoff) {
      const text = readRunnerLog();
      if (!text.includes(udid)) continue;
      const activeAt = lastRunnerActivityMs(text);
      if (activeAt !== undefined) {
        if (activeAt >= cutoff) return true;
      } else if (!text.includes("AGENT_DEVICE_RUNNER_IDLE_KEEPALIVE")) {
        // Runner just started and has not logged `Running tests...` yet.
        return true;
      }
    }
  }
  return false;
}

type AgentDeviceDaemonInfo = { pid?: number; version?: string };
type AgentDeviceSession = { name?: string; id?: string; device_udid?: string };

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Closes any live T3 `agent-device` sessions bound to `udid` so its XCTest runner and device claim don't linger. */
function closeAgentDeviceSessions(udid: string) {
  const daemonFile = join(AGENT_DEVICE_STATE_DIR, "daemon.json");
  if (!existsSync(daemonFile)) return;
  let daemon: AgentDeviceDaemonInfo;
  try {
    daemon = JSON.parse(readFileSync(daemonFile, "utf8")) as AgentDeviceDaemonInfo;
  } catch {
    return;
  }
  if (!daemon.pid || !daemon.version || !isPidAlive(daemon.pid)) return;
  const cli = join(
    AGENT_DEVICE_TOOLS,
    daemon.version,
    "node_modules/agent-device/bin/agent-device.mjs",
  );
  if (!existsSync(cli)) return;
  const raw = run(
    [process.execPath, cli, "session", "list", "--state-dir", AGENT_DEVICE_STATE_DIR, "--json"],
    { allowFail: true },
  );
  if (!raw) return;
  let sessions: AgentDeviceSession[];
  try {
    sessions =
      (JSON.parse(raw) as { data?: { sessions?: AgentDeviceSession[] } }).data?.sessions ?? [];
  } catch {
    return;
  }
  for (const session of sessions) {
    if (!session.name || (session.device_udid !== udid && session.id !== udid)) continue;
    run(
      [
        process.execPath,
        cli,
        "close",
        "--session",
        session.name,
        "--shutdown",
        "--state-dir",
        AGENT_DEVICE_STATE_DIR,
      ],
      { allowFail: true },
    );
  }
}

export const simulatorName = (worktree: string, n?: number) =>
  `${basename(worktree).replaceAll(/[^\w.-]/g, "-")}${n ? `-${n}` : ""}`;

export function pairedWatches(phone: Device): string[] {
  if (!hasSimctl()) return [];
  const { pairs } = JSON.parse(simctl("list", "pairs", "--json")) as {
    pairs: Record<string, { watch: { udid: string }; phone: { udid: string } }>;
  };
  return Object.values(pairs)
    .filter((pair) => pair.phone.udid === phone.udid)
    .map((pair) => pair.watch.udid);
}

/** Shuts down the simulator and the watches paired with it: ownership and idle tracking only cover phones, so a watch left booted is never collected. */
export function shutdown(device: Device) {
  closeAgentDeviceSessions(device.udid);
  const watches = isPhone(device) ? pairedWatches(device) : [];
  for (const udid of [device.udid, ...watches]) spawnSync("xcrun", ["simctl", "shutdown", udid]);
}

/** Deletes the simulator and every watch paired with it, which `simctl delete` of the phone leaves behind. */
export function remove(device: Device) {
  const watches = pairedWatches(device);
  shutdown(device);
  for (const udid of [device.udid, ...watches])
    run(["xcrun", "simctl", "delete", udid], { allowFail: true });
}

const RUNTIME_PREFIX = "com.apple.CoreSimulator.SimRuntime.";
const DEVICE_TYPE_PREFIX = "com.apple.CoreSimulator.SimDeviceType.";

function compareVersions(a: string, b: string): number {
  const normalize = (v: string) => `${v}.0.0`.split(".").slice(0, 3).join(".");
  return Bun.semver.order(normalize(a), normalize(b));
}

function formatRuntime(runtime: SimulatorRuntime): string {
  return runtime.buildversion
    ? `${runtime.identifier} (${runtime.buildversion})`
    : runtime.identifier;
}

function formatDeviceType(identifier?: string): string {
  if (!identifier) return "unknown model";
  return identifier.startsWith(DEVICE_TYPE_PREFIX)
    ? identifier.slice(DEVICE_TYPE_PREFIX.length)
    : identifier;
}

function formatAvailableModels(runtimes: SimulatorRuntime[]): string {
  const names = [...new Set(runtimes.flatMap((r) => r.supportedDeviceTypes.map((t) => t.name)))];
  return names.length ? names.join(", ") : "(none)";
}

function highestVersion<T extends { runtime: SimulatorRuntime }>(entries: T[]): T[] {
  let maxVersion = entries[0].runtime.version;
  for (const entry of entries) {
    if (compareVersions(entry.runtime.version, maxVersion) > 0) maxVersion = entry.runtime.version;
  }
  return entries.filter((entry) => compareVersions(entry.runtime.version, maxVersion) === 0);
}

/**
 * Picks an exact (runtime, deviceType) pair across available iOS runtimes without guessing.
 * Defaults to the newest `iPhone <N> Pro` on the newest runtime that provides one; throws on
 * missing models, missing default Pro types, or tied runtimes at the same highest iOS version.
 */
export function selectSimulatorSpec(
  runtimes: SimulatorRuntime[],
  options: { model?: string; runtime?: string } = {},
): SimulatorSpec {
  const iosRuntimes = runtimes.filter((r) => r.isAvailable && r.platform === "iOS");
  if (!iosRuntimes.length) {
    throw new Error("No iOS simulator runtime is installed. Add one in Xcode settings.");
  }

  let candidates = iosRuntimes;
  if (options.runtime !== undefined) {
    const requested = options.runtime.trim();
    if (!requested) {
      throw new Error(
        `--runtime cannot be empty. Available runtimes: ${iosRuntimes.map(formatRuntime).join(", ")}.`,
      );
    }
    const matched = iosRuntimes.filter(
      (r) => r.identifier === requested || r.identifier === `${RUNTIME_PREFIX}${requested}`,
    );
    if (!matched.length) {
      throw new Error(
        `No available iOS simulator runtime matches "${requested}". Available runtimes: ${iosRuntimes.map(formatRuntime).join(", ")}.`,
      );
    }
    if (matched.length > 1) {
      throw new Error(
        `Multiple available iOS simulator runtimes match "${requested}": ${matched.map(formatRuntime).join(", ")}. Pass the full identifier with --runtime <identifier>.`,
      );
    }
    candidates = matched;
  }

  if (options.model !== undefined) {
    const model = options.model.trim();
    if (!model) {
      throw new Error(
        `--model cannot be empty. Available models: ${formatAvailableModels(candidates)}.`,
      );
    }
    const matches = candidates.flatMap((runtime) =>
      runtime.supportedDeviceTypes
        .filter((type) => type.name === model)
        .map((type) => ({ runtime, type })),
    );
    if (!matches.length) {
      throw new Error(
        `No available iOS simulator runtime supports "${model}". Available models: ${formatAvailableModels(candidates)}. Pass one with --model "<name>".`,
      );
    }
    const best = highestVersion(matches);
    if (best.length > 1) {
      throw new Error(
        `Multiple iOS ${best[0].runtime.version} runtimes support "${model}": ${best.map((m) => formatRuntime(m.runtime)).join(", ")}. Pass --runtime <identifier> to choose one.`,
      );
    }
    return best[0];
  }

  const pros = candidates.flatMap((runtime) =>
    runtime.supportedDeviceTypes.flatMap((type) => {
      const match = type.name.match(/^iPhone (\d+) Pro$/);
      return match ? [{ runtime, type, generation: Number(match[1]) }] : [];
    }),
  );
  if (!pros.length) {
    throw new Error(
      `No available iOS simulator runtime has a default "iPhone <N> Pro" device type. Pass --model "<name>" explicitly. Available models: ${formatAvailableModels(candidates)}.`,
    );
  }
  const onNewestRuntime = highestVersion(pros);
  const maxGeneration = Math.max(...onNewestRuntime.map((entry) => entry.generation));
  const best = onNewestRuntime.filter((entry) => entry.generation === maxGeneration);
  if (best.length > 1) {
    throw new Error(
      `Multiple iOS ${best[0].runtime.version} runtimes support "${best[0].type.name}": ${best.map((m) => formatRuntime(m.runtime)).join(", ")}. Pass --runtime <identifier> to choose one.`,
    );
  }
  return { runtime: best[0].runtime, type: best[0].type };
}

/**
 * Resolves the worktree's simulator slot without guessing across duplicate names, unavailable
 * simulators, or an existing simulator whose model/runtime disagrees with explicit flags.
 */
export function selectExistingSimulator(
  all: Device[],
  {
    name: baseName,
    worktree,
    isTakenByOther,
    expectedSpec,
    requestedModel,
    requestedRuntime,
  }: {
    name: string;
    worktree: string;
    isTakenByOther: (device: Device) => boolean;
    expectedSpec?: SimulatorSpec;
    requestedModel?: string;
    requestedRuntime?: string;
  },
): { name: string; existing?: Device } {
  // Worktree directories repeat across projects (two `agent-migrate` checkouts), so a name another live worktree holds
  // gets a suffix from this worktree's path.
  const taken = all.some(
    (device) => device.name === baseName && isPhone(device) && isTakenByOther(device),
  );
  const name = taken ? `${baseName}-${Bun.hash(worktree).toString(36).slice(0, 6)}` : baseName;
  const matches = all.filter(
    (device) => device.name === name && isPhone(device) && !isTakenByOther(device),
  );
  if (matches.length > 1) {
    const details = matches
      .map(
        (d) => `${d.udid} (${formatDeviceType(d.deviceTypeIdentifier)}, ${d.runtime}, ${d.state})`,
      )
      .join(", ");
    throw new Error(
      `Multiple simulators match "${name}": ${details}. Delete the duplicates with \`xcrun simctl delete <udid>\` so only one remains.`,
    );
  }
  const existing = matches[0];
  if (!existing) return { name };
  if (existing.isAvailable === false) {
    throw new Error(
      `Simulator "${existing.name}" (${existing.udid}) is unavailable (${existing.runtime}). Delete it with \`xcrun simctl delete ${existing.udid}\` and rerun.`,
    );
  }
  if (expectedSpec) {
    if (
      requestedModel !== undefined &&
      existing.deviceTypeIdentifier !== expectedSpec.type.identifier
    ) {
      throw new Error(
        `Simulator "${existing.name}" (${existing.udid}) is ${formatDeviceType(existing.deviceTypeIdentifier)} on ${existing.runtime}, not "${expectedSpec.type.name}" (${expectedSpec.runtime.identifier}). Use another slot (e.g. \`agent-simulator udid 2 --model "${expectedSpec.type.name}"\`) or delete it with \`xcrun simctl delete ${existing.udid}\`.`,
      );
    }
    if (requestedRuntime !== undefined && existing.runtime !== expectedSpec.runtime.identifier) {
      throw new Error(
        `Simulator "${existing.name}" (${existing.udid}) uses ${existing.runtime}, not ${expectedSpec.runtime.identifier}. Use another slot (e.g. \`agent-simulator udid 2 --runtime "${expectedSpec.runtime.identifier}"\`) or delete it with \`xcrun simctl delete ${existing.udid}\`.`,
      );
    }
  }
  return { name, existing };
}

function listRuntimes(): SimulatorRuntime[] {
  if (!hasSimctl())
    throw new Error(
      "This Mac has no Xcode, so it cannot create an iOS simulator. Install Xcode and run `sudo xcode-select -s /Applications/Xcode.app`, or run this on a Mac that has it.",
    );
  const { runtimes } = JSON.parse(simctl("list", "runtimes", "--json")) as {
    runtimes: SimulatorRuntime[];
  };
  return runtimes;
}

/** The worktree's simulator, created on the newest iOS runtime as the asked model or its newest iPhone Pro when missing. */
export async function ensure(
  { root: worktree, linked }: Checkout,
  n?: number,
  dryRun = false,
  model?: string,
  runtime?: string,
) {
  if (n !== undefined && (!Number.isInteger(n) || n < 1)) {
    throw new Error(
      `Simulator slot must be a positive integer, got "${n}". Example: agent-simulator udid 2`,
    );
  }
  const all = devices();
  const takenByOther = (device: Device) => {
    const claimed = owner(device)?.worktree;
    return Boolean(claimed && claimed !== worktree && existsSync(join(claimed, ".git")));
  };
  const explicitSpec =
    model !== undefined || runtime !== undefined
      ? selectSimulatorSpec(listRuntimes(), { model, runtime })
      : undefined;
  const { name, existing } = selectExistingSimulator(all, {
    name: simulatorName(worktree, n),
    worktree,
    isTakenByOther: takenByOther,
    expectedSpec: explicitSpec,
    requestedModel: model,
    requestedRuntime: runtime,
  });
  const spec = existing ? undefined : (explicitSpec ?? selectSimulatorSpec(listRuntimes()));
  // T3's device hub hides simulators without a usage timestamp, even by explicit UDID.
  const firstBoot =
    !existing || (existing.state === "Shutdown" && !existing.lastUsedAt && !existing.lastBootedAt);
  if (dryRun) {
    if (spec) {
      console.error(
        `Would create simulator ${name} (${spec.type.name}, ${spec.runtime.identifier}).`,
      );
    }
    if (linked) console.error(`Would claim ${name} for ${worktree}.`);
    if (firstBoot) console.error(`Would boot ${name} for T3 Code.`);
    return existing?.udid;
  }

  const device = existing ?? createSimulator(name, spec!);
  // The main checkout never claims, so gc leaves the owner's own simulators alone.
  if (linked) claim(device, worktree);
  if (firstBoot) {
    await waitForRoom(`booting ${name}`);
    simctl("boot", device.udid);
  }
  return device.udid;
}

function createSimulator(name: string, spec: SimulatorSpec): Device {
  const udid = simctl("create", name, spec.type.identifier, spec.runtime.identifier);
  console.error(`Created simulator ${name} (${spec.type.name}, ${spec.runtime.identifier}).`);
  const created = devices().find((device) => device.udid === udid);
  if (!created) throw new Error(`simctl created ${name} but does not list it.`);
  return created;
}

/** Total CPU use across all cores, in percent, from the second of two `top` samples (the first covers all uptime). */
export function cpuUsage(): number {
  const samples = [
    ...run(["top", "-l", "2", "-n", "0", "-s", "1"]).matchAll(/CPU usage:.*?([\d.]+)% idle/g),
  ];
  const idle = samples.at(-1)?.[1];
  if (!idle) throw new Error("`top` printed no CPU usage line.");
  return Math.round(100 - Number(idle));
}

const bootedPhones = () =>
  devices().filter((device) => device.state === "Booted" && isPhone(device));

/**
 * Every booted simulator slows every other agent's build, so an agent boots one only while the Mac has room: total CPU
 * at or under CPU_LIMIT and fewer than MAX_BOOTED iPhone simulators running. After three minutes it exits 3, the code
 * agents treat as "rerun", so a tool call never hits the 600-second limit.
 */
export async function waitForRoom(what: string) {
  const blocked = () => {
    const booted = bootedPhones().length;
    if (booted >= MAX_BOOTED) return `${booted} simulators are booted (limit ${MAX_BOOTED})`;
    const usage = cpuUsage();
    return usage > CPU_LIMIT ? `CPU is at ${usage}% (limit ${CPU_LIMIT}%)` : undefined;
  };
  let reason = blocked();
  if (!reason) return;
  if (bootedPhones().length >= MAX_BOOTED) {
    for (const message of gc()) console.error(`gc: ${message}`);
    reason = blocked();
    if (!reason) return;
  }
  const deadline = Date.now() + WAIT_MS;
  console.error(`${reason}, so ${what} waits…`);
  while (reason) {
    if (Date.now() > deadline) {
      console.error(
        `Still waiting after 3 minutes: ${reason}. Rerun the same command to keep waiting.`,
      );
      process.exit(3);
    }
    await Bun.sleep(20_000);
    reason = blocked();
    if (reason) console.error(`${reason}.`);
  }
}

export function status(): string {
  const booted = bootedPhones().map((device) => device.name);
  const load = run(["sysctl", "-n", "vm.loadavg"], { allowFail: true })
    .replaceAll(/[{}]/g, "")
    .trim();
  return `CPU ${cpuUsage()}% (boots wait above ${CPU_LIMIT}%); load ${load} on ${navigator.hardwareConcurrency} cores; ${booted.length}/${MAX_BOOTED} booted simulators${booted.length ? ` (${booted.join(", ")})` : ""}.`;
}

/**
 * Deletes simulators whose claiming worktree is gone, shuts down claimed ones idle for 15 minutes that no running process
 * names, and deletes Xcode DerivedData whose workspace no longer exists.
 */
export function gc({ dryRun = false } = {}): string[] {
  const messages: string[] = [];
  const act = (message: string, action: () => void) => {
    messages.push(`${dryRun ? "Would: " : ""}${message}`);
    if (!dryRun) action();
  };
  const processes = run(["ps", "-axww", "-o", "command="], { allowFail: true }).split("\n");
  for (const device of devices()) {
    const claimed = owner(device);
    if (!claimed) continue;
    const inUse =
      processes.some((line) => isActiveDeviceProcess(line, device.udid)) ||
      drivenRecently(device.udid);
    if (!existsSync(join(claimed.worktree, ".git"))) {
      // Only a simulator made for that worktree is deleted; a stock one it borrowed just loses the claim.
      if (!namedFor(claimed.worktree).test(device.name))
        act(`release ${device.name}, claimed by the removed ${claimed.worktree}`, () =>
          unclaim(device),
        );
      else if (inUse)
        messages.push(
          `keep ${device.name}: in use, though its worktree ${claimed.worktree} is gone`,
        );
      else
        act(`delete simulator ${device.name}; its worktree ${claimed.worktree} is gone`, () =>
          remove(device),
        );
    } else if (device.state === "Booted" && Date.now() - claimed.lastUsed > IDLE_MS && !inUse) {
      act(
        `shut down ${device.name}, idle ${Math.round((Date.now() - claimed.lastUsed) / 60_000)} minutes`,
        () => shutdown(device),
      );
    }
  }
  const derivedData = join(homedir(), "Library/Developer/Xcode/DerivedData");
  for (const entry of existsSync(derivedData) ? readdirSync(derivedData) : []) {
    const info = join(derivedData, entry, "info.plist");
    if (!existsSync(info)) continue;
    const workspace = run(["plutil", "-extract", "WorkspacePath", "raw", info], {
      allowFail: true,
    });
    if (!workspace || existsSync(workspace)) continue;
    act(`delete DerivedData ${entry} of the removed ${workspace}`, () =>
      rmSync(join(derivedData, entry), { recursive: true, force: true }),
    );
  }
  return messages;
}
