import { expect, test } from "bun:test";
import { type Io, type Pr, ship, TimeoutError } from "./prShip";
import { nonInteractiveEnv } from "./shell";

const HEAD = "abc1234def";

/**
 * A GitHub on a fake clock. `durations` maps a command prefix (`gh pr merge`) to how long it takes, so a test can
 * make any phase slow. Commands honor `timeoutMs` the way `run` does: they burn the timeout, then throw.
 */
function fakeGitHub({
  repo = "smirea/procrastimate",
  checksDoneAt = 0,
  reviewDoneAt = 0,
  reviewState = "APPROVED",
  reviewBody = `claude-opus-5-5 · high\n\n<!-- reviewer:${"a".repeat(64)} -->`,
  reviewerCheckConclusion,
  humanCommentAt,
  durations = {},
  mergeable = "MERGEABLE",
  unresolvedThreads = [],
}: {
  repo?: string;
  checksDoneAt?: number;
  reviewDoneAt?: number | null;
  reviewState?: string;
  reviewBody?: string;
  reviewerCheckConclusion?: string;
  humanCommentAt?: number;
  durations?: Record<string, number>;
  mergeable?: string;
  unresolvedThreads?: { path: string; line: number | null; login: string; body: string }[];
} = {}) {
  const start = Date.parse("2026-10-31T12:00:00Z");
  let now = start;
  let state = "OPEN";
  const calls: string[] = [];
  const elapsed = () => now - start;
  const pr = (): Pr => ({
    number: 7,
    url: `https://github.com/${repo}/pull/7`,
    state,
    headRefOid: HEAD,
    baseRefName: "main",
    mergeable,
    statusCheckRollup: [
      elapsed() >= checksDoneAt
        ? { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }
        : { __typename: "CheckRun", name: "ci", status: "IN_PROGRESS" },
      ...(reviewerCheckConclusion
        ? [
            {
              __typename: "CheckRun",
              name: "Reviewer",
              status: "COMPLETED",
              conclusion: reviewerCheckConclusion,
              detailsUrl: `https://github.com/${repo}/pull/7#pullrequestreview-1`,
            },
          ]
        : []),
    ],
  });
  const answer = (cmd: string): string => {
    if (cmd === "git rev-parse HEAD") return HEAD;
    if (cmd.startsWith("gh repo view")) return repo;
    if (cmd.startsWith("gh pr view")) return JSON.stringify(pr());
    if (cmd.startsWith("gh api graphql")) {
      const reviews =
        reviewDoneAt !== null && elapsed() >= reviewDoneAt
          ? [
              {
                author: { login: "stefan-ai-reviewer", __typename: "Bot" },
                state: reviewState,
                body: reviewBody,
                url: `https://github.com/${repo}/pull/7#pullrequestreview-1`,
                submittedAt: new Date(start + reviewDoneAt).toISOString(),
                commit: { oid: HEAD },
              },
            ]
          : [];
      const comments =
        humanCommentAt !== undefined && elapsed() >= humanCommentAt
          ? [
              {
                author: { login: "smirea", __typename: "User" },
                updatedAt: new Date(start + humanCommentAt).toISOString(),
              },
            ]
          : [];
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: unresolvedThreads.map((thread, index) => ({
                  isResolved: false,
                  path: thread.path,
                  line: thread.line,
                  comments: {
                    nodes: [
                      {
                        author: { login: thread.login, __typename: "User" },
                        body: thread.body,
                        url: `https://github.com/${repo}/pull/7#discussion_r${index + 1}`,
                        updatedAt: new Date(start).toISOString(),
                      },
                    ],
                  },
                })),
              },
              reviews: { nodes: reviews },
              comments: { nodes: comments },
            },
          },
        },
      });
    }
    if (cmd.startsWith("gh pr merge")) {
      state = "MERGED";
      return "";
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
  const io: Io = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    run: (cmd, options = {}) => {
      const line = cmd.join(" ");
      calls.push(line);
      const duration =
        Object.entries(durations).find(([prefix]) => line.startsWith(prefix))?.[1] ?? 1000;
      if (options.timeoutMs !== undefined && duration > options.timeoutMs) {
        now += options.timeoutMs;
        throw new TimeoutError(`\`${line}\` ran past ${options.timeoutMs}ms`);
      }
      now += duration;
      return answer(line);
    },
    log: () => {},
  };
  return { io, calls, elapsed };
}

const BUDGET_MS = 500_000;
const merged = (calls: string[]) => calls.some((call) => call.startsWith("gh pr merge"));

test("pr-ship exits 3 before its budget runs out however slow a phase is", async () => {
  for (const [durations, checksDoneAt] of [
    [{ "gh pr merge": 120_000 }, 470_000],
    [{ "gh pr view": 90_000 }, 480_000],
    [{ "gh api graphql": 200_000 }, 300_000],
    [{ "gh pr view": 900_000 }, 0],
  ] as const) {
    const github = fakeGitHub({ checksDoneAt, durations });
    const verdict = await ship(github.io, { merge: true, budgetMs: BUDGET_MS });
    expect(github.elapsed()).toBeLessThanOrEqual(BUDGET_MS);
    expect(verdict.code).toBe(3);
  }
});

test("a green mergeable PR with no unresolved review threads is merged and exits 0", async () => {
  const github = fakeGitHub({ checksDoneAt: 60_000 });
  expect((await ship(github.io, { merge: true, budgetMs: BUDGET_MS })).code).toBe(0);
  expect(merged(github.calls)).toBe(true);
});

test("a PR with unresolved review threads exits 1 without merging", async () => {
  const github = fakeGitHub({
    unresolvedThreads: [{ path: "src/app.ts", line: 12, login: "reviewer", body: "Null crash" }],
  });
  expect((await ship(github.io, { merge: true, budgetMs: BUDGET_MS })).code).toBe(1);
  expect(merged(github.calls)).toBe(false);
});

test("a PR that conflicts with its base exits 2 without merging", async () => {
  const github = fakeGitHub({ mergeable: "CONFLICTING" });
  expect((await ship(github.io, { merge: true, budgetMs: BUDGET_MS })).code).toBe(2);
  expect(merged(github.calls)).toBe(false);
});

test("owned repos wait for stefan-ai-reviewer on HEAD before merging", async () => {
  const github = fakeGitHub({ checksDoneAt: 0, reviewDoneAt: 60_000 });
  const once = await ship(github.io, { merge: true, once: true, budgetMs: BUDGET_MS });
  expect(once.code).toBe(3);
  expect(merged(github.calls)).toBe(false);

  const waited = await ship(github.io, { merge: true, budgetMs: BUDGET_MS });
  expect(waited.code).toBe(0);
  expect(merged(github.calls)).toBe(true);
});

test("unaddressed changes requested by stefan-ai-reviewer exit 1 until a human reply triggers re-review", async () => {
  const blocked = fakeGitHub({
    reviewState: "CHANGES_REQUESTED",
    reviewBody: `**1 finding** · claude-opus-5-5 · high\n\n**[P1]** Simplify architecture.\n\n<!-- reviewer:${"a".repeat(64)} -->`,
  });
  const blockedVerdict = await ship(blocked.io, { merge: true, once: true, budgetMs: BUDGET_MS });
  expect(blockedVerdict.code).toBe(1);
  expect(merged(blocked.calls)).toBe(false);

  const replied = fakeGitHub({
    reviewState: "CHANGES_REQUESTED",
    reviewBody: `**1 finding** · claude-opus-5-5 · high\n\n**[P1]** Simplify architecture.\n\n<!-- reviewer:${"a".repeat(64)} -->`,
    humanCommentAt: 1000,
  });
  const repliedVerdict = await ship(replied.io, { merge: true, once: true, budgetMs: BUDGET_MS });
  expect(repliedVerdict.code).toBe(3);
  expect(merged(replied.calls)).toBe(false);
});

test("external repos merge without waiting for stefan-ai-reviewer", async () => {
  const github = fakeGitHub({ repo: "someone/other", reviewDoneAt: null });
  expect((await ship(github.io, { merge: true, once: true, budgetMs: BUDGET_MS })).code).toBe(0);
  expect(merged(github.calls)).toBe(true);
});

test("a Reviewer action_required check run surfaces review threads instead of gh run view instructions", async () => {
  const github = fakeGitHub({
    reviewState: "CHANGES_REQUESTED",
    reviewerCheckConclusion: "ACTION_REQUIRED",
    unresolvedThreads: [
      { path: "src/app.ts", line: 12, login: "stefan-ai-reviewer", body: "Null crash" },
    ],
  });
  const verdict = await ship(github.io, { merge: true, once: true, budgetMs: BUDGET_MS });
  expect(verdict.code).toBe(1);
  expect(verdict.message).toContain("Unresolved review threads");
  expect(verdict.message).not.toContain("gh run view");
  expect(merged(github.calls)).toBe(false);
});

test("nonInteractiveEnv strips forced color and TTY variables so gh JSON output never contains ANSI escapes", () => {
  const env = nonInteractiveEnv({
    PATH: "/usr/bin",
    CLICOLOR_FORCE: "1",
    GH_FORCE_TTY: "1",
    FORCE_COLOR: "1",
    GH_TOKEN: "keep-me",
  });
  expect(env.CLICOLOR_FORCE).toBeUndefined();
  expect(env.GH_FORCE_TTY).toBeUndefined();
  expect(env.FORCE_COLOR).toBeUndefined();
  expect(env.NO_COLOR).toBe("1");
  expect(env.CLICOLOR).toBe("0");
  expect(env.GH_PAGER).toBe("");
  expect(env.GH_PROMPT_DISABLED).toBe("1");
  expect(env.GH_TOKEN).toBe("keep-me");
});
