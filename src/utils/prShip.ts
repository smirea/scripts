import { spawnSync } from "node:child_process";

import { gitEnvironment } from "./worktreeCache";

const POLL_MS = 20_000;
const EXIT_RESERVE_MS = 2_000;
const REVIEWED_OWNERS = new Set(["smirea", "smirea-ai"]);
const REVIEWER_BOT = "stefan-ai-reviewer";
const REVIEWER_CHECK_NAME = "Reviewer";
const REVIEWER_RECEIPT = /<!-- reviewer:[a-f0-9]{64} -->/;

type Check = {
  __typename: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
};
export type Pr = {
  number: number;
  url: string;
  state: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: string;
  statusCheckRollup: Check[];
};

export type Io = {
  now(): number;
  sleep(ms: number): Promise<void>;
  run(cmd: string[], options?: { timeoutMs?: number }): string;
  log(line: string): void;
};
export type Verdict = { code: 0 | 1 | 2 | 3; message: string };

export class TimeoutError extends Error {}

/**
 * Strips forced-color and TTY env vars so `gh --json` and `gh api` never emit ANSI escape sequences into captured
 * stdout (which happens in harnesses that export `CLICOLOR_FORCE=1` or `GH_FORCE_TTY`).
 */
export function nonInteractiveEnv(base: NodeJS.ProcessEnv = gitEnvironment()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    NO_COLOR: "1",
    CLICOLOR: "0",
    GH_PAGER: "",
    GH_PROMPT_DISABLED: "1",
  };
  delete env.CLICOLOR_FORCE;
  delete env.GH_FORCE_TTY;
  delete env.FORCE_COLOR;
  return env;
}

/** Runs a command and answers its trimmed stdout, killing it after `timeoutMs` with a `TimeoutError`. */
export function runBounded(cmd: string[], { timeoutMs }: { timeoutMs?: number } = {}): string {
  const result = spawnSync(cmd[0]!, cmd.slice(1), {
    encoding: "utf8",
    env: nonInteractiveEnv(),
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new TimeoutError(`\`${cmd.join(" ")}\` ran past ${timeoutMs}ms`);
  if (result.status !== 0)
    throw new Error(`\`${cmd.join(" ")}\` failed\n${result.stderr ?? ""}${result.stdout ?? ""}`);
  return (result.stdout ?? "").trim();
}

function parseJson<T>(raw: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    const preview = JSON.stringify(raw.slice(0, 200));
    throw new Error(`${context} returned invalid JSON (${(error as Error).message}): ${preview}`, {
      cause: error,
    });
  }
}

class Exit extends Error {
  constructor(readonly verdict: Verdict) {
    super(verdict.message);
  }
}
function exit(code: Verdict["code"], message: string): never {
  throw new Exit({ code, message });
}

function checks(pr: Pr) {
  const all = pr.statusCheckRollup.map((check) => ({
    name: check.name ?? check.context ?? "?",
    done:
      check.__typename === "StatusContext"
        ? check.state !== "PENDING"
        : check.status === "COMPLETED",
    ok: ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion ?? check.state ?? ""),
    url: check.detailsUrl ?? check.targetUrl ?? "",
  }));
  return {
    all,
    failed: all.filter((check) => check.done && !check.ok),
    pending: all.filter((check) => !check.done),
  };
}

/**
 * Drives the current branch's open PR to a verdict. Waits for CI and (on `smirea`/`smirea-ai` repos)
 * `stefan-ai-reviewer` on the current commit, checks for conflicts, unresolved GitHub review threads,
 * and unaddressed changes requested, and merges when green. The budget is a hard stop: every command
 * is killed when it would outlive it. With `once` it never waits: an agent whose T3 PR watch does the
 * waiting runs it on each wake.
 */
export async function ship(
  io: Io,
  { merge, budgetMs, once = false }: { merge: boolean; budgetMs: number; once?: boolean },
): Promise<Verdict> {
  const deadline = io.now() + budgetMs;
  function bounded(cmd: string[]): string {
    const timeoutMs = deadline - EXIT_RESERVE_MS - io.now();
    const name = `\`${cmd.slice(0, 3).join(" ")}\``;
    if (timeoutMs <= 0) exit(3, `The budget ran out before ${name}. Rerun.`);
    try {
      return io.run(cmd, { timeoutMs });
    } catch (error) {
      if (error instanceof TimeoutError) exit(3, `The budget ran out during ${name}. Rerun.`);
      throw error;
    }
  }
  const gh = (args: string[]) => bounded(["gh", ...args]);

  function view(): Pr {
    try {
      return parseJson<Pr>(
        gh([
          "pr",
          "view",
          "--json",
          "number,url,state,headRefOid,baseRefName,mergeable,statusCheckRollup",
        ]),
        "`gh pr view`",
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("no pull requests found"))
        exit(1, "This branch has no PR. Push it and open one with `gh pr create`, then rerun.");
      throw error;
    }
  }

  function reviewStatus(owner: string, repo: string, number: number, headRefOid: string) {
    const query = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved path line comments(first:100){nodes{author{login __typename} body url updatedAt}}}} reviews(last:100){nodes{author{login __typename} state body url submittedAt commit{oid}}} comments(last:50){nodes{author{login __typename} updatedAt}}}}}`;
    type Author = { login: string; __typename?: string } | null;
    const data = parseJson<{
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: {
                isResolved: boolean;
                path: string;
                line: number | null;
                comments: {
                  nodes: { author: Author; body: string; url: string; updatedAt?: string }[];
                };
              }[];
            };
            reviews?: {
              nodes: {
                author: Author;
                state: string;
                body: string;
                url: string;
                submittedAt: string;
                commit: { oid: string } | null;
              }[];
            };
            comments?: {
              nodes: { author: Author; updatedAt: string }[];
            };
          };
        };
      };
    }>(
      gh([
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `repo=${repo}`,
        "-F",
        `number=${number}`,
      ]),
      "`gh api graphql`",
    );
    const prData = data.data.repository.pullRequest;
    const threads = prData.reviewThreads.nodes
      .filter((thread) => !thread.isResolved)
      .map((thread) => {
        const comment = thread.comments.nodes[0]!;
        return `- ${thread.path}:${thread.line ?? "?"} (${comment.author?.login ?? "unknown"}) ${comment.body.split("\n")[0]!.slice(0, 200)}\n  ${comment.url}`;
      });
    const reviews = prData.reviews?.nodes ?? [];
    const botReviews = reviews
      .filter(
        (review) =>
          review.commit?.oid === headRefOid &&
          (review.author?.login.toLowerCase() === REVIEWER_BOT ||
            REVIEWER_RECEIPT.test(review.body)),
      )
      .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    const latestBotReview = botReviews.at(-1);

    const isHuman = (author: Author) =>
      !!author && author.__typename !== "Bot" && author.login.toLowerCase() !== REVIEWER_BOT;
    const humanTimestamps: string[] = [];
    for (const comment of prData.comments?.nodes ?? []) {
      if (isHuman(comment.author)) humanTimestamps.push(comment.updatedAt);
    }
    for (const thread of prData.reviewThreads.nodes) {
      for (const comment of thread.comments.nodes) {
        if (isHuman(comment.author) && comment.updatedAt) humanTimestamps.push(comment.updatedAt);
      }
    }
    for (const review of reviews) {
      if (isHuman(review.author) && review.body.trim()) humanTimestamps.push(review.submittedAt);
    }
    const hasNewerHumanComment =
      !!latestBotReview && humanTimestamps.some((ts) => ts > latestBotReview.submittedAt);

    return { threads, latestBotReview, hasNewerHumanComment };
  }

  try {
    const head = bounded(["git", "rev-parse", "HEAD"]);
    const [owner, repo] = gh([
      "repo",
      "view",
      "--json",
      "nameWithOwner",
      "-q",
      ".nameWithOwner",
    ]).split("/") as [string, string];
    while (true) {
      const pr = view();
      if (pr.state === "MERGED") exit(0, `Merged: ${pr.url}`);
      if (pr.state === "CLOSED") exit(1, `${pr.url} is closed.`);
      if (pr.headRefOid !== head)
        exit(
          1,
          `The PR head is ${pr.headRefOid.slice(0, 7)} but HEAD is ${head.slice(0, 7)}. Push, then rerun.`,
        );
      if (pr.mergeable === "CONFLICTING")
        exit(
          2,
          `${pr.url} conflicts with ${pr.baseRefName}, so CI will not run. Rebase onto origin/${pr.baseRefName}, push, rerun.`,
        );

      const { all, failed, pending } = checks(pr);
      const ciFailed = failed.filter((check) => check.name !== REVIEWER_CHECK_NAME);
      const reviewerFailed = failed.filter((check) => check.name === REVIEWER_CHECK_NAME);
      if (ciFailed.length)
        exit(
          1,
          `Failing checks:\n${ciFailed.map((check) => `- ${check.name} ${check.url}`).join("\n")}\nRead logs with \`gh run view <run id> --log-failed\`, fix the cause, push, rerun.`,
        );
      const { threads, latestBotReview, hasNewerHumanComment } = reviewStatus(
        owner,
        repo,
        pr.number,
        pr.headRefOid,
      );
      if (threads.length)
        exit(
          1,
          `Unresolved review threads:\n${threads.join("\n")}\nFix or answer each, resolve the thread, push, rerun.`,
        );

      const waiting = [
        ...(all.length ? [] : ["checks to start"]),
        ...pending.map((check) => check.name),
      ];
      let waitingOnReviewer = pending.some((check) => check.name === REVIEWER_CHECK_NAME);
      if (REVIEWED_OWNERS.has(owner.toLowerCase())) {
        if (!latestBotReview) {
          if (reviewerFailed.length) {
            exit(
              1,
              `Reviewer check failed:\n${reviewerFailed.map((check) => `- ${check.name} ${check.url}`).join("\n")}\nCheck the review run or re-trigger by pushing/commenting.`,
            );
          }
          if (!waitingOnReviewer) waiting.push(`${REVIEWER_BOT} review`);
          waitingOnReviewer = true;
        } else if (latestBotReview.state !== "APPROVED") {
          const needsAddress =
            latestBotReview.state === "CHANGES_REQUESTED" ||
            /\*\*\[P[012]\]\*\*/.test(latestBotReview.body);
          if (needsAddress && hasNewerHumanComment) {
            if (!waitingOnReviewer) waiting.push(`${REVIEWER_BOT} follow-up review`);
            waitingOnReviewer = true;
          } else if (needsAddress) {
            const summary = latestBotReview.body.replace(REVIEWER_RECEIPT, "").trim();
            exit(
              1,
              `Unaddressed ${REVIEWER_BOT} review (${latestBotReview.url}):\n${summary}\nFix and push, or reply on GitHub with evidence so ${REVIEWER_BOT} can re-review and approve.`,
            );
          }
        }
      }
      if (reviewerFailed.length && !waitingOnReviewer) {
        exit(
          1,
          `Reviewer check failed:\n${reviewerFailed.map((check) => `- ${check.name} ${check.url}`).join("\n")}\nFix and push, or reply on GitHub so ${REVIEWER_BOT} can re-review.`,
        );
      }
      if (!waiting.length && pr.mergeable === "MERGEABLE") {
        if (!merge) exit(0, `Ready to merge: ${pr.url}`);
        gh(["pr", "merge", String(pr.number), "--merge"]);
        continue;
      }
      if (!waiting.length) waiting.push("GitHub to compute mergeability");
      if (once) exit(3, `Still waiting on ${waiting.join(", ")}. Rerun on the next PR watch wake.`);
      if (io.now() + POLL_MS > deadline) exit(3, `Still waiting on ${waiting.join(", ")}. Rerun.`);
      io.log(`Waiting on ${waiting.join(", ")}…`);
      await io.sleep(POLL_MS);
    }
  } catch (error) {
    if (error instanceof Exit) return error.verdict;
    throw error;
  }
}
