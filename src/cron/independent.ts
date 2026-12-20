import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import { WHOOP_APP_TOKEN_FILE } from "../whoopApp";
import { needsPerson, type Step } from "./steps";

/**
 * Independent tasks that have no dependency on disk cleanup or package upgrades. They run first (including
 * immediately on boot/wake before heavy maintenance waits) and are never skipped when other cron steps fail.
 */
export const INDEPENDENT_STEPS: Step[] = [{ name: "whoop app token", action: whoopAppToken }];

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
