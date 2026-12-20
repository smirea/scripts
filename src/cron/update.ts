import { accessSync, constants, existsSync, lstatSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

import { run } from "../utils/shell";
import { WHOOP_APP_TOKEN_FILE } from "../whoopApp";
import { canSudo, exec, needsPerson, type Step, sudoRule } from "./steps";

const home = homedir();
const BREW_ENV = {
  HOMEBREW_NO_AUTO_UPDATE: "1",
  HOMEBREW_NO_ENV_HINTS: "1",
  HOMEBREW_NO_INSTALL_CLEANUP: "1",
};
/** Newer Homebrew labels services `sh.brew.<formula>`; a Mac whose service was set up before that keeps `homebrew.mxcl.<formula>`. */
function tailscaleService() {
  const label = ["sh.brew.tailscale", "homebrew.mxcl.tailscale"].find((candidate) =>
    existsSync(`/Library/LaunchDaemons/${candidate}.plist`),
  );
  if (!label) throw new Error("no Homebrew tailscale LaunchDaemon in /Library/LaunchDaemons");
  return `system/${label}`;
}
const CODEX_APP = "/Applications/Codex.app";
const SKILLS_SETUP = path.join(home, "code/ai-files/setup-skills.ts");

/**
 * A global `bun` package links over ~/.bun/bin/bun, the binary launchd starts this job with. On 2026-11-22 its
 * postinstall failed inside `bun update --global`, deleted that binary, and launchd silently stopped running the job.
 */
function assertNoGlobalBunPackage() {
  const manifest = path.join(home, ".bun/install/global/package.json");
  if (!existsSync(manifest)) return;
  const { dependencies = {} } = JSON.parse(readFileSync(manifest, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  if ("bun" in dependencies)
    throw new Error(
      "`bun` is a global package, which replaces ~/.bun/bin/bun; run `bun remove --global bun`, reinstall bun with `curl -fsSL https://bun.sh/install | bash`, then `cron install`.",
    );
}

/** Formulae `brew upgrade` must not touch: each needs a restart the bulk upgrade doesn't do. */
const HELD: Record<string, string> = {
  tailscale: "the tailscale step upgrades it and restarts its daemon",
  container:
    "upgrading restarts the home-mac apps; run `brew upgrade container && brew services restart container`, then `setup-repo-container start --name <app>` for each",
};

export const UPDATE_STEPS: Step[] = [
  { name: "homebrew", action: homebrew },
  { name: "tailscale", action: tailscale },
  {
    name: "bun",
    action: (dryRun) => {
      assertNoGlobalBunPackage();
      exec(["bun", "upgrade"], dryRun);
      exec(["bun", "update", "--global", "--latest"], dryRun);
    },
  },
  // devrage is `npm link`ed from ~/code/devrage, so only the package managers are named.
  {
    name: "npm globals",
    action: (dryRun) =>
      exec(
        ["npm", "install", "--global", "--allow-scripts=pnpm", "npm@latest", "pnpm@latest"],
        dryRun,
      ),
  },
  {
    name: "agent CLIs",
    action: (dryRun) => {
      exec(["claude", "update"], dryRun);
      exec(["cursor-agent", "update"], dryRun);
      exec(["grok", "update"], dryRun);
      exec(["cua-driver", "update", "--apply"], dryRun);
    },
  },
  { name: "codex app", action: codexApp },
  { name: "uv tools", action: (dryRun) => exec(["uv", "tool", "upgrade", "--all"], dryRun) },
  { name: "app store", action: appStore },
  {
    name: "skills and plugins",
    action: (dryRun) => exec([SKILLS_SETUP, ...(dryRun ? ["--dry-run"] : [])], false),
  },
  { name: "whoop app token", action: whoopAppToken },
];

function homebrew(dryRun: boolean): string[] {
  exec(["brew", "update"], dryRun, BREW_ENV);
  const outdated = JSON.parse(run(["brew", "outdated", "--json=v2"], { env: BREW_ENV })) as {
    formulae: { name: string }[];
    casks: { name: string }[];
  };
  const formulae = outdated.formulae.map((formula) => formula.name);
  const blocked = blockedCasks(outdated.casks.map((cask) => cask.name));
  for (const fix of blocked.values()) needsPerson(fix);
  const upgrade = [
    ...formulae.filter((name) => !HELD[name]),
    ...outdated.casks.map((cask) => cask.name).filter((name) => !blocked.has(name)),
  ];
  if (upgrade.length) exec(["brew", "upgrade", ...upgrade], dryRun, BREW_ENV);
  try {
    exec(["brew", "cleanup", "--prune=all"], dryRun, BREW_ENV);
  } catch (error) {
    // tailscaled runs as root, so every replaced tailscale keg holds a root-owned binary brew can't delete.
    const kegs = (error as Error).message.match(/^\s+\/opt\/homebrew\/Cellar\/\S+$/gm);
    if (!kegs) throw error;
    console.log(
      `warning: brew can't delete root-owned old kegs; run \`sudo rm -rf ${kegs.map((keg) => keg.trim()).join(" ")}\``,
    );
  }
  return formulae.filter((name) => HELD[name]).map((name) => `held ${name}: ${HELD[name]}`);
}

/** A path brew can only replace as root: someone else owns it, or its directory is not writable. */
function needsRoot(target: string): boolean {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && stat.uid !== process.getuid!()) return true;
  const dir = path.dirname(target);
  if (!existsSync(dir)) return false;
  try {
    accessSync(dir, constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

/**
 * Outdated casks `brew upgrade` would fail on, with the fix for each. One failed cask makes the whole command exit 1,
 * so these are left out and the rest still upgrade.
 */
function blockedCasks(tokens: string[]): Map<string, string> {
  const blocked = new Map<string, string>();
  if (!tokens.length) return blocked;
  const { casks } = JSON.parse(
    run(["brew", "info", "--cask", "--json=v2", ...tokens], { env: BREW_ENV }),
  ) as {
    casks: { token: string; artifacts: Record<string, unknown>[] }[];
  };
  const passwordless = canSudo("anything");
  for (const { token, artifacts } of casks) {
    // The upgrade first moves the installed app aside, and stops when someone deleted it by hand.
    const missingApp = artifacts
      .filter((artifact) => "app" in artifact && typeof artifact.target === "string")
      .map((artifact) => artifact.target as string)
      .find((target) => !existsSync(target));
    if (missingApp) {
      blocked.set(
        token,
        `cask ${token} can't upgrade because ${missingApp} is gone; run \`brew reinstall --cask ${token}\`, or \`brew uninstall --cask --force ${token}\` if you deleted it on purpose`,
      );
      continue;
    }
    if (passwordless) continue;
    // brew asks sudo for these mid-upgrade, after it has already moved the app aside, and then never moves it back.
    const reason = artifacts.some((artifact) => "pkg" in artifact || "installer" in artifact)
      ? "its .pkg installer"
      : artifacts
          .map((artifact) => artifact.target)
          .filter((target) => typeof target === "string")
          .filter(needsRoot)
          .map((target) => `replacing ${target}`)[0];
    if (reason)
      blocked.set(
        token,
        `cask ${token} needs your password for ${reason}; run \`brew upgrade --cask ${token}\` in a terminal`,
      );
  }
  return blocked;
}

const tailscaleStatus = () =>
  JSON.parse(run(["/opt/homebrew/bin/tailscale", "status", "--json"])) as {
    Version: string;
    BackendState: string;
    Self?: { ExitNodeOption?: boolean };
  };

const installedVersion = () => run(["/opt/homebrew/bin/tailscale", "version"]).split("\n")[0]!;

// The daemon keeps running the old binary until it restarts, and this Mac is an exit node, so it has to come back.
function tailscale(dryRun: boolean): string[] {
  if (
    !run(["brew", "list", "--formula", "--versions", "tailscale"], {
      allowFail: true,
      env: BREW_ENV,
    })
  )
    return ["the tailscale formula is not installed; a Tailscale.app install updates itself"];
  const running = tailscaleStatus().Version.split("-t")[0]!;
  const outdated = run(["brew", "outdated", "--formula", "--quiet", "tailscale"], {
    allowFail: true,
    env: BREW_ENV,
  });
  if (!outdated && installedVersion() === running) return [`tailscale ${running} is current`];
  const restart = ["/bin/launchctl", "kickstart", "-k", tailscaleService()];
  if (!canSudo(restart)) {
    needsPerson(
      `tailscale ${running} needs ${outdated ? "an upgrade and " : ""}a daemon restart, which needs a passwordless sudo rule; run \`${sudoRule("tailscale", restart.join(" "))}\``,
    );
    return [];
  }
  if (outdated) exec(["brew", "upgrade", "--formula", "tailscale"], dryRun, BREW_ENV);
  if (dryRun) return [`would restart tailscale ${running}`];
  const installed = installedVersion();
  run(["sudo", "-n", ...restart]);
  for (let attempt = 0; attempt < 30; attempt++) {
    Bun.sleepSync(2000);
    try {
      const status = tailscaleStatus();
      if (
        status.BackendState === "Running" &&
        status.Version.startsWith(installed) &&
        status.Self?.ExitNodeOption
      )
        return [`tailscale ${running} → ${installed}; exit node online`];
    } catch {}
  }
  throw new Error(
    `tailscale ${installed} did not come back as an exit node within a minute of restarting`,
  );
}

// `mas upgrade` needs root and runs `sudo` itself when it lacks it, which fails without a terminal for the password.
function appStore(dryRun: boolean): string[] {
  const mas = Bun.which("mas");
  if (!mas)
    throw new Error(
      "`mas` is not on PATH; install it with `brew install mas`, then rerun `cron install`.",
    );
  const outdated = run([mas, "outdated"])
    .split("\n")
    .filter(Boolean)
    .map((line) => /^\s*\d+\s+(.+?)\s+\(/.exec(line)?.[1] ?? line.trim());
  if (!outdated.length) return ["App Store apps are current"];
  if (!canSudo([mas, "upgrade"])) {
    needsPerson(
      `${outdated.join(", ")} ${outdated.length === 1 ? "waits" : "wait"} for \`mas upgrade\`, which needs root; run \`mas upgrade\` in a terminal, or let cron run it with \`${sudoRule("mas", `${mas} upgrade`)}\``,
    );
    return [];
  }
  exec(["sudo", "-n", mas, "upgrade"], dryRun);
  return [];
}

// The app updates itself through Sparkle, which only checks while the app runs.
function codexApp(dryRun: boolean): string[] {
  if (!existsSync(CODEX_APP)) return [`${CODEX_APP} is not installed`];
  const version = () =>
    run(
      [
        "/usr/libexec/PlistBuddy",
        "-c",
        "Print :CFBundleShortVersionString",
        `${CODEX_APP}/Contents/Info.plist`,
      ],
      {
        allowFail: true,
      },
    );
  const before = version();
  if (dryRun) return [`would let Codex ${before} check for an update`];
  run(["defaults", "write", "com.openai.codex", "SUEnableAutomaticChecks", "-bool", "true"]);
  run(["defaults", "write", "com.openai.codex", "SUAutomaticallyUpdate", "-bool", "true"]);
  if (Bun.spawnSync(["pgrep", "-x", "Codex"]).exitCode === 0)
    return [`Codex ${before} is running, so Sparkle updates it on its own`];
  run(["open", "-gj", CODEX_APP]);
  Bun.sleepSync(120_000);
  run(["osascript", "-e", 'tell application id "com.openai.codex" to quit'], { allowFail: true });
  const after = version();
  return [after === before ? `Codex ${before} is current` : `Codex ${before} → ${after}`];
}

function whoopAppToken(dryRun: boolean): string[] {
  if (!existsSync(WHOOP_APP_TOKEN_FILE)) return ["no WHOOP app session saved"];
  const args = ["whoop-pull", "--app-keepalive", ...(dryRun ? ["--dry-run"] : [])];
  const result = spawnSync(args[0]!, args.slice(1), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status === 0) return output ? [output] : ["WHOOP app token checked"];
  if (/rejected|expired|no refresh token|no whoop app token/i.test(output)) {
    needsPerson(`WHOOP app session needs sign-in; run \`whoop-pull --app-login\``);
    return [];
  }
  throw new Error(output || `\`${args.join(" ")}\` exited ${result.status ?? result.signal}`);
}
