import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { syncFork, type Fork } from "./fork-sync";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args],
    { cwd, env: process.env },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function commit(cwd: string, file: string, content: string): void {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", `${file}: ${content}`);
}

/** An upstream with one commit, a fork of it on origin with one commit of ours, and a checkout of the fork. */
function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "fork-sync-"));
  dirs.push(root);
  const upstream = path.join(root, "upstream");
  const checkout = path.join(root, "checkout");
  git(root, "init", "-q", upstream);
  commit(upstream, "shared.txt", "base");
  git(root, "init", "-q", "--bare", path.join(root, "origin.git"));
  git(root, "clone", "-q", upstream, checkout);
  git(checkout, "remote", "rename", "origin", "upstream");
  git(checkout, "remote", "add", "origin", path.join(root, "origin.git"));
  commit(checkout, "ours.txt", "fork change");
  git(checkout, "push", "-q", "origin", "main");
  const fork: Fork = { name: "t", dir: checkout, branch: "main", upstream: "upstream" };
  return { upstream, checkout, fork };
}

const quiet = () => {};

test("a rebase conflict is aborted, leaving the fork checkout as it was, and reports blocked", async () => {
  const { upstream, checkout, fork } = setup();
  commit(upstream, "ours.txt", "upstream edits the same file");
  const before = git(checkout, "rev-parse", "HEAD");
  expect((await syncFork(fork, quiet)).kind).toBe("blocked");
  expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
  expect(git(checkout, "status", "--porcelain")).toBe("");
});

test("uncommitted changes in the fork checkout block the sync before anything moves", async () => {
  const { upstream, checkout, fork } = setup();
  commit(upstream, "theirs.txt", "upstream change");
  writeFileSync(path.join(checkout, "ours.txt"), "edited");
  const before = git(checkout, "rev-parse", "HEAD");
  expect((await syncFork(fork, quiet)).kind).toBe("blocked");
  expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
});

function runSync(home: string, t3: string, ...args: string[]) {
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const calls = path.join(home, "calls");
  writeFileSync(calls, "");
  writeFileSync(
    path.join(bin, "t3"),
    `#!/bin/sh
echo "t3 $*" >> "$HOME/calls"
${t3}
`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(bin, "osascript"), '#!/bin/sh\necho "osascript $*" >> "$HOME/calls"\n', {
    mode: 0o755,
  });
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", path.join(import.meta.dir, "fork-sync.ts"), "run", ...args],
    {
      env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(1);
  return readFileSync(calls, "utf8");
}

test("a conflict starts a silent Neon High repair with a non-recursive retry and settlement", () => {
  const { upstream, checkout } = setup();
  const home = path.dirname(checkout);
  commit(upstream, "ours.txt", "upstream conflict");
  mkdirSync(path.join(home, "code"));
  symlinkSync(checkout, path.join(home, "code/tinybar"));
  const calls = runSync(home, `echo '{"threadId":"thread","runId":"run"}'`);
  expect(calls).toContain(
    "t3 thread start --json --provider antigravity --model gemini-4-neon --option thought_level=high",
  );
  expect(calls).toContain(path.join(home, "code/tinybar"));
  expect(calls).toContain("fork-sync run --fork tinybar --no-auto-fix");
  expect(calls).toContain('t3_thread_organize with action "settle"');
  expect(calls).not.toContain("osascript");
});

test("a failed sync only notifies if T3 cannot start a run", () => {
  const home = mkdtempSync(path.join(tmpdir(), "fork-sync-"));
  dirs.push(home);
  expect(runSync(home, "exit 1")).toContain("osascript -e display notification");
  expect(runSync(home, `echo '{"threadId":"thread","runId":null}'`)).toContain(
    "Could not start the tinybar auto-fix",
  );
  expect(runSync(home, "exit 1", "--no-auto-fix")).toBe("");
  expect(runSync(home, "exit 1", "--dry-run")).toBe("");
});
