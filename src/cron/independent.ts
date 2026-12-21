import { spawnSync } from "node:child_process";

import { needsPerson, type Step } from "./steps";

/**
 * Independent tasks that have no dependency on disk cleanup or package upgrades. They run first (including
 * immediately on boot/wake before heavy maintenance waits) and are never skipped when other cron steps fail.
 */
export const INDEPENDENT_STEPS: Step[] = [
  { name: "whoop cloud session", action: whoopCloudSession },
];

function whoopCloudSession(dryRun: boolean): string[] {
  const args = ["whoop-pull", "--app-keepalive", ...(dryRun ? ["--dry-run"] : [])];
  const result = spawnSync(args[0]!, args.slice(1), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status === 0) return output ? [output] : ["WHOOP Cloudflare session healthy"];
  if (/ABM_OWNER_TOKEN is not set/i.test(output)) {
    return ["ABM_OWNER_TOKEN not configured"];
  }
  if (
    /needs sign-in|not configured|rejected|expired|no refresh token|auth_required/i.test(output)
  ) {
    needsPerson(`WHOOP session in Cloudflare needs sign-in; run \`whoop-pull --app-login\``);
    return [];
  }
  throw new Error(output || `\`${args.join(" ")}\` exited ${result.status ?? result.signal}`);
}
