import { spawnSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import path from "node:path";

import { allocated, freeBytes, human } from "../utils/disk";
import { gitEnvironment } from "../utils/worktreeCache";

export { allocated, freeBytes, human };

export const STATE_DIR = path.join(homedir(), ".local/state/cron");
export const LOG_FILE = path.join(homedir(), "Library/Logs/cron.log");

/**
 * An action logs as it goes or returns its report; either way a later failure in the step keeps what came before.
 * - `dependsOn`: hard dependencies that must succeed before this step runs; if any failed or was skipped, this step is skipped.
 * - `after`: soft ordering constraints; those steps run first when selected, even if they fail.
 * Steps with neither are independent and always run regardless of other failures.
 */
export type Step = {
  name: string;
  dependsOn?: readonly string[];
  after?: readonly string[];
  action: (dryRun: boolean) => string[] | void;
};

const handoffs: { step: string; fix: string }[] = [];
let currentStep = "";

/**
 * Records a missing prerequisite only a person can provide (a permission, a password), with the exact fix. The step
 * skips that work instead of failing, so the nightly log fails only on things cron could have done itself.
 */
export function needsPerson(fix: string) {
  handoffs.push({ step: currentStep, fix });
  console.log(`needs a person: ${fix}`);
}

export function printHandoffs() {
  if (!handoffs.length) return;
  console.log(
    `\nNeeds a person:\n${handoffs.map(({ step, fix }) => `- ${step}: ${fix}`).join("\n")}`,
  );
}

/** A sudoers.d rule that lets cron run exactly `command` as root without a password; visudo rejects a malformed rule. */
export function sudoRule(file: string, command: string) {
  return `echo '${userInfo().username} ALL=(root) NOPASSWD: ${command}' | sudo EDITOR=tee visudo -f /etc/sudoers.d/${file}`;
}

/**
 * Whether a `sudo -l` listing lets `command` run as root without a password: a NOPASSWD entry names it (alone or with
 * these exact arguments) or is ALL; `'anything'` asks for ALL. The exit status of `sudo -n -l <command>` can't say:
 * under the default `listpw=any`, one unrelated NOPASSWD entry makes listing passwordless for every allowed command.
 */
export function sudoListingAllows(listing: string, command: string[] | "anything"): boolean {
  const rules: string[] = [];
  const section = listing.split(/^User \S+ may run the following commands on .*:$/m)[1] ?? "";
  for (const line of section.split("\n")) {
    const entry = /^\s+\(([^)]*)\)\s*(.*)$/.exec(line);
    if (!entry || !/\b(ALL|root)\b/.test(entry[1]!.split(":")[0]!)) continue;
    let passwordless = false;
    for (let item of entry[2]!.split(/,\s*/)) {
      for (let tag = /^([A-Z_]+):\s*/.exec(item); tag; tag = /^([A-Z_]+):\s*/.exec(item)) {
        if (tag[1] === "NOPASSWD") passwordless = true;
        else if (tag[1] === "PASSWD") passwordless = false;
        item = item.slice(tag[0].length);
      }
      if (passwordless) rules.push(item.trim());
    }
  }
  return rules.some(
    (rule) =>
      rule === "ALL" ||
      (command !== "anything" && (rule === command.join(" ") || rule === command[0])),
  );
}

/** Whether cron, which has no terminal, can run `command` through `sudo -n`. */
export function canSudo(command: string[] | "anything"): boolean {
  const listing = Bun.spawnSync(["sudo", "-n", "-l"], { stdout: "pipe", stderr: "ignore" });
  return listing.exitCode === 0 && sudoListingAllows(listing.stdout.toString(), command);
}

/**
 * Orders steps so every `dependsOn` and `after` predecessor in `steps` runs first, preserving declaration order when
 * unconstrained. Validates that every referenced step name exists in `knownNames` (defaulting to `steps`) and rejects
 * dependency cycles.
 */
export function orderSteps(steps: readonly Step[], knownNames?: ReadonlySet<string>): Step[] {
  const byName = new Map<string, Step>();
  for (const step of steps) {
    if (byName.has(step.name)) throw new Error(`Duplicate cron step name: "${step.name}".`);
    byName.set(step.name, step);
  }
  const known = knownNames ?? new Set(byName.keys());
  for (const step of steps) {
    for (const ref of [...(step.dependsOn ?? []), ...(step.after ?? [])]) {
      if (!known.has(ref)) {
        throw new Error(`Cron step "${step.name}" references unknown step "${ref}".`);
      }
      if (ref === step.name) {
        throw new Error(`Cron step "${step.name}" cannot depend on itself.`);
      }
    }
  }

  const ordered: Step[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (step: Step, trail: string[]) => {
    const current = state.get(step.name);
    if (current === "done") return;
    if (current === "visiting") {
      throw new Error(`Cyclic cron step dependency: ${[...trail, step.name].join(" -> ")}.`);
    }
    state.set(step.name, "visiting");
    for (const ref of [...(step.dependsOn ?? []), ...(step.after ?? [])]) {
      const pred = byName.get(ref);
      if (pred) visit(pred, [...trail, step.name]);
    }
    state.set(step.name, "done");
    ordered.push(step);
  };
  for (const step of steps) visit(step, []);
  return ordered;
}

/**
 * Runs steps in dependency order. Independent steps (and steps with only `after` ordering) always run even when other
 * steps fail; a step with `dependsOn` is skipped if any of its selected prerequisites failed or was skipped.
 */
export function runSteps(
  title: string,
  steps: readonly Step[],
  dryRun: boolean,
  knownNames?: ReadonlySet<string>,
) {
  if (!steps.length) return [];
  const ordered = orderSteps(steps, knownNames);
  console.log(`\n# ${new Date().toISOString()} ${title}${dryRun ? " (dry run)" : ""}`);
  const failed: string[] = [];
  const outcomes = new Map<string, "ok" | "failed" | "skipped">();
  for (const step of ordered) {
    console.log(`\n## ${step.name}`);
    const blockedBy = (step.dependsOn ?? []).filter((dep) => {
      const status = outcomes.get(dep);
      return status === "failed" || status === "skipped";
    });
    if (blockedBy.length) {
      outcomes.set(step.name, "skipped");
      console.log(`skipped: dependency failed (${blockedBy.join(", ")})`);
      continue;
    }
    currentStep = step.name;
    try {
      for (const line of step.action(dryRun) ?? []) console.log(line);
      outcomes.set(step.name, "ok");
    } catch (error) {
      outcomes.set(step.name, "failed");
      failed.push(step.name);
      console.error(`FAILED: ${(error as Error).message}`);
    }
  }
  return failed;
}

const COMMAND_TIMEOUT_MS = 20 * 60_000;

/**
 * Runs an update command, or with `dryRun` only names it, and logs the command with the end of its output.
 * The timeout keeps a command that waits for input (a password, a license prompt) from stalling the whole run.
 */
export function exec(cmd: string[], dryRun: boolean, env: Record<string, string> = {}) {
  if (dryRun) {
    console.log(`would run: ${cmd.join(" ")}`);
    return;
  }
  console.log(`$ ${cmd.join(" ")}`);
  const result = spawnSync(cmd[0]!, cmd.slice(1), {
    encoding: "utf8",
    env: { ...gitEnvironment(), ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status !== 0)
    throw new Error(
      `\`${cmd.join(" ")}\` ${result.error ? `failed: ${result.error.message}` : `exited ${result.status ?? result.signal}`}\n${output.split("\n").slice(-20).join("\n")}`,
    );
  for (const line of output.split("\n").filter(Boolean).slice(-3)) console.log(`  ${line}`);
}
