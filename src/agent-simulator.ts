#!/usr/bin/env bun
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { createScript } from "./utils/createScript";
import { checkout, run } from "./utils/shell";
import {
  claim,
  devices,
  ensure,
  gc,
  ownedBy,
  pairedWatches,
  remove,
  shutdown,
  status,
  waitForRoom,
} from "./utils/simulators";

const LAUNCHD_LABEL = "com.stefan.agent-simulator-gc";
const GC_INTERVAL_SECONDS = 20 * 60;
const PLIST = path.join(homedir(), "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const LOG_FILE = path.join(homedir(), "Library/Logs/agent-simulator-gc.log");

function here() {
  const current = checkout(process.cwd());
  if (!current) throw new Error("Run this inside a git checkout.");
  return current;
}

await createScript("agent-simulator")
  .usage(
    "$0 <command>\n\nThe iOS simulators agent worktrees own. Driving them (taps, screenshots, recordings) is T3 Code's `device_open`; this picks, boots, limits, and cleans them up.",
  )
  .command(
    "udid [n]",
    "Print this worktree's simulator UDID, creating and claiming it as needed and booting it once for T3 Code",
    (y) =>
      y
        .positional("n", { type: "number", describe: "an extra simulator, named <worktree>-<n>" })
        .option("model", {
          type: "string",
          describe:
            'device to create when missing, such as "iPhone Duo"; the newest iPhone Pro by default',
        })
        .option("runtime", {
          type: "string",
          describe:
            'iOS runtime identifier (e.g. "iOS-27-2" or full com.apple.CoreSimulator.SimRuntime.*) to disambiguate or require',
        })
        .option("dry-run", { type: "boolean", default: false }),
    async (argv) => {
      const udid = await ensure(here(), argv.n, argv.dryRun, argv.model, argv.runtime);
      if (udid) console.log(udid);
    },
  )
  .command(
    "claim <udid>",
    "Claim a simulator for this worktree (a no-op in the main checkout)",
    (y) => y.positional("udid", { type: "string", demandOption: true }),
    (argv) => {
      const { root, linked } = here();
      const device = devices().find((device) => device.udid === argv.udid);
      if (!device) throw new Error(`No simulator ${argv.udid}.`);
      if (linked) claim(device, root);
    },
  )
  .command(
    "wait [udid]",
    "Wait until the Mac has room to boot a simulator; exits 3 after 3 minutes (rerun)",
    (y) =>
      y.positional("udid", {
        type: "string",
        describe: "skip the wait when this simulator is already booted",
      }),
    async (argv) => {
      const device = argv.udid ? devices().find((device) => device.udid === argv.udid) : undefined;
      if (argv.udid && !device) throw new Error(`No simulator ${argv.udid}.`);
      if (device?.state === "Booted") return;
      await waitForRoom(`booting ${device?.name ?? "a simulator"}`);
    },
  )
  .command("stop", "Shut down this worktree's simulators", {}, () => {
    const all = devices();
    const booted = new Set(
      all.filter((device) => device.state !== "Shutdown").map((device) => device.udid),
    );
    // A phone already shut down (T3's device_close) still owns a booted paired watch.
    const own = ownedBy(here().root, all).filter(
      (device) => booted.has(device.udid) || pairedWatches(device).some((udid) => booted.has(udid)),
    );
    for (const device of own) {
      shutdown(device);
      console.log(`Shut down ${device.name}.`);
    }
    if (!own.length) console.log("No simulator of this worktree is running.");
  })
  .command(
    "remove <worktree>",
    "Delete the simulators a worktree owns, with their paired watches",
    (y) => y.positional("worktree", { type: "string", demandOption: true }),
    (argv) => {
      for (const device of ownedBy(argv.worktree)) {
        remove(device);
        console.log(`Deleted simulator ${device.name}.`);
      }
    },
  )
  .command(
    "gc",
    "Delete simulators of removed worktrees, shut down idle ones, and delete orphaned DerivedData",
    (y) => y.option("dry-run", { type: "boolean", default: false }),
    (argv) => {
      for (const message of gc({ dryRun: argv.dryRun })) console.log(message);
      console.log(status());
    },
  )
  .command(
    "install",
    "Install the 20-minute LaunchAgent that runs `agent-simulator gc`",
    (y) => y.option("dry-run", { type: "boolean", default: false }),
    (argv) => installGcLaunchAgent(argv.dryRun),
  )
  .command("uninstall", "Remove the `agent-simulator gc` LaunchAgent", {}, () =>
    uninstallGcLaunchAgent(),
  )
  .command("status", "Print CPU, load, and booted simulators", {}, () => console.log(status()))
  .demandCommand(1)
  .parseAsync();

function installGcLaunchAgent(dryRun: boolean) {
  const bun = Bun.which("bun");
  if (!bun)
    throw new Error(
      "`bun` is not on PATH; install it (curl -fsSL https://bun.sh/install | bash) and rerun.",
    );
  const home = homedir();
  const pathEnv = [
    path.dirname(bun),
    path.join(home, "bin"),
    path.join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  const args = [bun, "--no-env-file", import.meta.path, "gc"];
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${arg}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${home}</string>
  <key>StartInterval</key>
  <integer>${GC_INTERVAL_SECONDS}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${pathEnv}</string>
  </dict>
</dict>
</plist>
`;
  if (dryRun) {
    console.log(`Would write ${PLIST}:\n${plist}`);
    return;
  }
  mkdirSync(path.dirname(PLIST), { recursive: true });
  mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  writeFileSync(PLIST, plist);
  const domain = `gui/${process.getuid!()}`;
  run(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`], { allowFail: true });
  run(["launchctl", "bootstrap", domain, PLIST]);
  console.log(`Installed ${PLIST} (every ${GC_INTERVAL_SECONDS / 60} min). Logs: ${LOG_FILE}`);
}

function uninstallGcLaunchAgent() {
  const domain = `gui/${process.getuid!()}`;
  run(["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`], { allowFail: true });
  if (existsSync(PLIST)) unlinkSync(PLIST);
  console.log(`Removed ${PLIST}.`);
}
