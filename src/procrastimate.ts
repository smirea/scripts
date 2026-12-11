#!/usr/bin/env bun
import { createScript } from "./utils/createScript";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import env from "./env";

type Named = { id: string; name: string };
type Attachment = { id: string; name?: string; bytes?: number };
type Task = {
  id: string;
  title: string;
  notes: string | null;
  projectId: string;
  sectionId: string | null;
  parentId: string | null;
  priority: number;
  labelIds: string[];
  attachments: Attachment[];
  completedAt: number | null;
  reactions: { emoji: string; authorIds: string[] }[];
};
type Section = Named & { projectId: string };
type View = { projects: Named[]; labels: Named[]; sections: Section[]; tasks: Task[] };
type Comment = { body: string; createdAt: number; author: { name: string; kind: string } };

const repoRoot = path.resolve(import.meta.dir, "..");
const describeRequest = (method: string, pathname: string, body?: unknown) =>
  `${method} ${pathname}${body === undefined ? "" : ` ${typeof body === "string" ? body : JSON.stringify(body)}`}`;

// A proxy or Worker crash answers with a whole HTML page, which buried the status and the hint under markup.
function errorBody(text: string): string {
  if (!/^\s*</.test(text)) return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  const title = text.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
  return `(HTML error page${title ? `: ${title}` : ""})`;
}

/** One command's session with the API. Under `dryRun`, reads still run and every write lands in `plan` instead. */
class Api {
  readonly plan: string[] = [];

  constructor(readonly dryRun = false) {}

  /** Every write asks this first: under --dry-run it records the write and answers true, so the caller skips it. */
  skip(step: string): boolean {
    if (this.dryRun) this.plan.push(step);
    return this.dryRun;
  }

  async call(method: string, pathname: string, body?: unknown): Promise<Response> {
    if (this.dryRun && method !== "GET")
      throw new Error(
        `bug: ${describeRequest(method, pathname)} ran under --dry-run; gate it with skip()`,
      );
    // Reads retry on transient errors; writes don't, because a retried write can land twice.
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(env.PROCRASTIMATE_API_URL + pathname, {
          method,
          headers: {
            Authorization: `Bearer ${env.PROCRASTIMATE_TOKEN}`,
            "Content-Type": "application/json",
          },
          body:
            body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        });
        if (res.ok) return res;
        const quotaTripped = res.status === 503 && res.headers.has("x-quota-tripped");
        const hint = quotaTripped
          ? `; daily quota tripped (${res.headers.get("x-quota-tripped")}); retry after ${res.headers.get("retry-after") ?? "UTC midnight"}s`
          : res.status === 401
            ? `; the token may be stale: run \`env-manager down\` in ${repoRoot}`
            : res.status === 404
              ? "; check the id with `procrastimate tasks <project>`, or the path with `procrastimate GET /docs/agent`"
              : res.status >= 500 && method !== "GET"
                ? "; the write may still have landed: check with `procrastimate tasks <project>` before rerunning"
                : "";
        const error = new Error(
          `${method} ${pathname}: ${res.status} ${errorBody(await res.text())}${hint}`,
        );
        if (method !== "GET" || attempt >= 3 || res.status < 500 || quotaTripped)
          throw Object.assign(error, { final: true });
      } catch (error) {
        if (method !== "GET" || attempt >= 3 || (error as { final?: boolean }).final) throw error;
      }
      await Bun.sleep(1000 * (attempt + 1));
    }
  }

  async json<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    return (await this.call(method, pathname, body)).json() as Promise<T>;
  }

  view(params?: {
    tasks?: "all" | "open" | "none";
    project?: string;
    task?: string;
    clients?: boolean;
  }): Promise<View> {
    const query = new URLSearchParams();
    if (params?.tasks) query.set("tasks", params.tasks);
    if (params?.project) query.set("project", params.project);
    if (params?.task) query.set("task", params.task);
    if (params?.clients === false) query.set("clients", "false");
    const suffix = query.size ? `?${query.toString()}` : "";
    return this.json<View>("GET", `/view${suffix}`);
  }

  async link(id: string): Promise<string> {
    const body = { target: { kind: "task", id } };
    if (this.skip(describeRequest("POST", "/links", body))) return "<link>";
    return (await this.json<{ url: string }>("POST", "/links", body)).url;
  }

  /** Comments `comment` unless a comment already starts with `key`; safe to rerun. */
  async comment(task: string, comment: string, key: string) {
    const { comments } = await this.json<{ comments: Comment[] }>("GET", `/comments?id=${task}`);
    const body = { taskId: task, body: comment };
    if (
      !comments.some((c) => c.body.startsWith(key)) &&
      !this.skip(describeRequest("POST", "/comments", body))
    )
      await this.call("POST", "/comments", body);
  }

  /** Comments `comment` unless a comment already starts with `key`, then completes the task; safe to rerun. */
  async complete(task: string, comment: string, key: string) {
    if (comment) await this.comment(task, comment, key);
    const open = findTask(await this.view({ task, clients: false }), task).completedAt === null;
    const completion = `/tasks/complete?id=${task}`;
    if (open && !this.skip(describeRequest("POST", completion)))
      await this.call("POST", completion);
    if (!this.dryRun) console.log(`completed ${task}`);
  }

  report() {
    if (!this.dryRun) return;
    console.log(
      this.plan.length
        ? `dry run, would run:\n${this.plan.map((step) => `  ${step}`).join("\n")}`
        : "dry run: nothing to write",
    );
  }
}

const webOrigin = new URL(env.PROCRASTIMATE_API_URL).origin;
const taskUrl = (id: string) => `${webOrigin}/inbox?task=${encodeURIComponent(id)}`;
const escapeTitle = (title: string) => title.replace(/[[\]\\]/g, "\\$&");
const taskRef = (task: Pick<Task, "id" | "title">) =>
  `[${escapeTitle(task.title)}](${taskUrl(task.id)})`;

function projectId(view: View, nameOrId: string): string {
  const matches = view.projects.filter((p) => p.id === nameOrId || p.name === nameOrId);
  if (matches.length !== 1)
    throw new Error(
      `expected one project named ${nameOrId}, found ${matches.length}; projects: ${view.projects.map((p) => p.name).join(", ")}`,
    );
  return matches[0]!.id;
}

/** A section of the project by name, ignoring case like the API, or by id. */
function sectionId(view: View, pid: string, nameOrId: string): string {
  const inProject = view.sections.filter((s) => s.projectId === pid);
  const match = inProject.find(
    (s) => s.id === nameOrId || s.name.toLowerCase() === nameOrId.toLowerCase(),
  );
  if (!match)
    throw new Error(
      `no section ${nameOrId} in that project; sections: ${inProject.map((s) => s.name).join(", ") || "none"}. \`procrastimate sections <project> ${nameOrId}\` creates it`,
    );
  return match.id;
}

/** Subtasks hold no section; they sit in their root's. */
function rootSection(view: View, task: Task): string | null {
  const byId = new Map(view.tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  let current = task;
  while (current.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = byId.get(current.parentId);
    if (!parent) break;
    current = parent;
  }
  return current.sectionId;
}

function openTasks(view: View, project: string, section?: string): Task[] {
  const pid = projectId(view, project);
  const sid = section === undefined ? undefined : sectionId(view, pid, section);
  return view.tasks.filter(
    (t) =>
      t.projectId === pid &&
      t.completedAt === null &&
      (sid === undefined || rootSection(view, t) === sid),
  );
}

function findTask(view: View, id: string): Task {
  const task = view.tasks.find((t) => t.id === id);
  if (!task)
    throw new Error(`no task ${id}; \`procrastimate tasks <project>\` lists open task ids`);
  return task;
}

function labelId(view: View, name: string): string {
  const label = view.labels.find((l) => l.name === name);
  if (!label)
    throw new Error(
      `no label '${name}'; labels: ${view.labels.map((l) => l.name).join(", ")}. The AI account can't create labels, so ask Stefan to`,
    );
  return label.id;
}

const REACTIONS: Record<string, string> = {
  up: "👍",
  down: "👎",
  eyes: "👀",
  stop: "🛑",
  question: "❓",
};

/** An emoji, its name, or `none`; the name spares a shell or a prompt from carrying the emoji. */
function reactionArg(value: string): string | null {
  if (value === "none") return null;
  const emoji = REACTIONS[value] ?? value;
  if (!Object.values(REACTIONS).includes(emoji))
    throw new Error(
      `unknown reaction '${value}'; use one of ${Object.entries(REACTIONS)
        .map(([name, e]) => `${e} (${name})`)
        .join(", ")}, or none`,
    );
  return emoji;
}

const dryRun = {
  type: "boolean",
  default: false,
  describe: "Do the reads, then print the writes it would make instead of making them.",
} as const;

const cli = createScript("procrastimate");
cli
  .usage(`$0 <command>

ProcrastiMate's agent API as the AI account, with PROCRASTIMATE_TOKEN from env-manager project \`scripts\`.
\`procrastimate GET /docs/agent\` is the full API guide.`)
  .command(
    "tasks <project>",
    "Open tasks with section, parent, priority, label names, reactions, notes, and each title as a markdown link to the task in the app.",
    (command) =>
      command
        .positional("project", {
          type: "string",
          demandOption: true,
          describe: "Project name or id.",
        })
        .option("reaction", {
          type: "string",
          describe:
            "Only tasks with this reaction from anyone: an emoji or its name (eyes, question, stop, up, down).",
        })
        .option("section", {
          type: "string",
          describe: "Only tasks in this section (name or id), judged by a subtask's root.",
        }),
    async (argv) => {
      const view = await new Api().view({ tasks: "open", clients: false });
      const names = (list: Named[]) => new Map(list.map((x) => [x.id, x.name]));
      const labels = names(view.labels);
      const sections = names(view.sections);
      const only = argv.reaction === undefined ? null : reactionArg(argv.reaction);
      for (const t of openTasks(view, argv.project, argv.section)) {
        if (only && !t.reactions.some((r) => r.emoji === only)) continue;
        const reactions = t.reactions
          .map((r) => r.emoji + (r.authorIds.length > 1 ? r.authorIds.length : ""))
          .join("");
        console.log(
          `${t.id} p${t.priority} section=${sections.get(t.sectionId ?? "") ?? "-"} parent=${t.parentId ?? "-"}` +
            ` labels=${t.labelIds.map((id) => labels.get(id)).join(",")} reactions=${reactions || "-"}` +
            ` attachments=${t.attachments.length}`,
        );
        console.log(`  ${taskRef(t)}`);
        if (t.notes) console.log(`  ${t.notes.replaceAll("\n", "\n  ")}`);
      }
    },
  )
  .command(
    "new <project> <file>",
    "Open task ids whose first 8 characters the file doesn't mention, such as tasks a session log hasn't seen.",
    (command) =>
      command
        .positional("project", {
          type: "string",
          demandOption: true,
          describe: "Project name or id.",
        })
        .positional("file", {
          type: "string",
          demandOption: true,
          describe: "File to search for known task ids.",
        })
        .option("section", {
          type: "string",
          describe: "Only tasks in this section (name or id), judged by a subtask's root.",
        }),
    async (argv) => {
      const known = readFileSync(argv.file, "utf8");
      for (const t of openTasks(
        await new Api().view({ tasks: "open", clients: false }),
        argv.project,
        argv.section,
      ))
        if (!known.includes(t.id.slice(0, 8))) console.log(t.id);
    },
  )
  .command(
    "comments <task>",
    "The task's comments, oldest first.",
    (command) =>
      command.positional("task", { type: "string", demandOption: true, describe: "Task id." }),
    async (argv) => {
      const { comments } = await new Api().json<{ comments: Comment[] }>(
        "GET",
        `/comments?id=${argv.task}`,
      );
      for (const c of comments.toSorted((a, b) => a.createdAt - b.createdAt))
        console.log(
          `[${new Date(c.createdAt).toISOString().slice(0, 19)}Z ${c.author.name} (${c.author.kind})] ${c.body}`,
        );
    },
  )
  .command(
    "comment <task> <body>",
    "Comment on the task as the AI account, unless the same comment is already there; safe to rerun.",
    (command) =>
      command
        .positional("task", { type: "string", demandOption: true, describe: "Task id." })
        .positional("body", {
          type: "string",
          demandOption: true,
          describe: "Comment text; links show as links.",
        })
        .option("dry-run", dryRun),
    async (argv) => {
      const api = new Api(argv.dryRun);
      await api.comment(argv.task, argv.body, argv.body);
      api.report();
    },
  )
  .command(
    "images <task> <dir>",
    "Download the task's images as <dir>/<task>-<n>.<ext> and its files as <dir>/<task>-<name>, and print their paths.",
    (command) =>
      command
        .positional("task", { type: "string", demandOption: true, describe: "Task id." })
        .positional("dir", {
          type: "string",
          demandOption: true,
          describe: "Output directory, created if missing.",
        }),
    async (argv) => {
      const api = new Api();
      const { attachments } = findTask(
        await api.view({ task: argv.task, clients: false }),
        argv.task,
      );
      mkdirSync(argv.dir, { recursive: true });
      let n = 0;
      for (const { id, name, bytes = 0 } of attachments) {
        if (!name) {
          const res = await api.call("GET", `/images?id=${id}&size=full`);
          const ext = (res.headers.get("content-type") ?? "image/jpeg")
            .replace("image/", "")
            .replace("jpeg", "jpg");
          const out = path.join(argv.dir, `${argv.task}-${++n}.${ext}`);
          await Bun.write(out, res);
          console.log(out);
          continue;
        }
        const file = await (await api.call("GET", `/images?id=${id}&size=file`)).arrayBuffer();
        if (file.byteLength !== bytes)
          throw new Error(
            `attachment ${id} came back with ${file.byteLength} of ${bytes} bytes; rerun to download it again`,
          );
        const out = path.join(argv.dir, `${argv.task}-${name}`);
        await Bun.write(out, file);
        console.log(out);
      }
    },
  )
  .command(
    "link <tasks..>",
    'Print "[<title>](<url>)" for each task, linking to it in the signed-in app. --public publishes a read-only page anyone can open and links that instead.',
    (command) =>
      command
        .positional("tasks", {
          type: "string",
          array: true,
          demandOption: true,
          describe: "Task ids.",
        })
        .option("public", {
          type: "boolean",
          default: false,
          describe:
            "Publish a public read-only link, only to share a task with someone other than Stefan.",
        })
        .option("dry-run", dryRun),
    async (argv) => {
      const api = new Api(argv.dryRun);
      const bulk = argv.tasks.length > 10 ? await api.view({ clients: false }) : null;
      for (const id of argv.tasks) {
        const view = bulk ?? (await api.view({ task: id, clients: false }));
        const task = findTask(view, id);
        console.log(
          argv.public ? `[${escapeTitle(task.title)}](${await api.link(id)})` : taskRef(task),
        );
      }
      api.report();
    },
  )
  .command(
    "label <task>",
    "Add or remove labels by name, keeping the others.",
    (command) =>
      command
        .positional("task", { type: "string", demandOption: true, describe: "Task id." })
        .option("add", {
          type: "string",
          array: true,
          default: [] as string[],
          describe: "Label names to add.",
        })
        .option("remove", {
          type: "string",
          array: true,
          default: [] as string[],
          describe: "Label names to remove.",
        })
        .option("dry-run", dryRun)
        .check((argv) => {
          if (argv.add.length + argv.remove.length === 0)
            throw new Error("Pass --add or --remove with a label name.");
          return true;
        }),
    async (argv) => {
      const api = new Api(argv.dryRun);
      const view = await api.view({ task: argv.task, clients: false });
      const ids = new Set(findTask(view, argv.task).labelIds);
      for (const name of argv.add) ids.add(labelId(view, name));
      for (const name of argv.remove) ids.delete(labelId(view, name));
      const body = { labelIds: [...ids] };
      const target = `/tasks?id=${argv.task}`;
      if (!api.skip(describeRequest("PATCH", target, body))) {
        const updated = await api.json<Task>("PATCH", target, body);
        console.log(JSON.stringify({ id: updated.id, labelIds: updated.labelIds }));
      }
      api.report();
    },
  )
  .command(
    "react <reaction> <tasks..>",
    "Set the AI account's one reaction on each task, replacing the one it had, or take it back with `none`; safe to rerun.",
    (command) =>
      command
        .positional("reaction", {
          type: "string",
          demandOption: true,
          describe:
            "An emoji (👍 👎 👀 🛑 ❓), its name (up, down, eyes, stop, question), or none.",
        })
        .positional("tasks", {
          type: "string",
          array: true,
          demandOption: true,
          describe: "Task ids.",
        })
        .option("dry-run", dryRun),
    async (argv) => {
      const emoji = reactionArg(argv.reaction);
      const api = new Api(argv.dryRun);
      for (const task of argv.tasks) {
        const target = `/reactions?id=${task}`;
        const body = { emoji };
        if (api.skip(describeRequest("PUT", target, body))) continue;
        const { reactions } = await api.json<Pick<Task, "reactions">>("PUT", target, body);
        console.log(
          `${task} ${reactions.map((r) => `${r.emoji}${r.authorIds.length}`).join(" ") || "-"}`,
        );
      }
      api.report();
    },
  )
  .command(
    "file <project> <title> [notes]",
    'Add a task unless an open one in the project has this title, and print "<id> [<title>](<url>)"; safe to rerun.',
    (command) =>
      command
        .positional("project", {
          type: "string",
          demandOption: true,
          describe: "Project name or id.",
        })
        .positional("title", { type: "string", demandOption: true })
        .positional("notes", { type: "string" })
        .option("section", { type: "string", describe: "Section name or id." })
        .option("parent", { type: "string", describe: "Parent task id." })
        .option("dry-run", dryRun),
    async (argv) => {
      const api = new Api(argv.dryRun);
      const view = await api.view({ tasks: "open", clients: false });
      const pid = projectId(view, argv.project);
      const sid = argv.section === undefined ? undefined : sectionId(view, pid, argv.section);
      const findIn = (current: View) =>
        current.tasks.find(
          (t) => t.projectId === pid && t.title === argv.title && t.completedAt === null,
        )?.id;
      const body = {
        projectId: pid,
        title: argv.title,
        ...(argv.notes && { notes: argv.notes }),
        ...(sid && { sectionId: sid }),
        ...(argv.parent && { parentId: argv.parent }),
      };
      const existing = findIn(view);
      if (existing || !api.skip(describeRequest("POST", "/tasks", body))) {
        const post = async () => (await api.json<{ id: string }>("POST", "/tasks", body)).id;
        const reload = async () =>
          findIn(await api.view({ tasks: "open", project: pid, clients: false }));
        // A failed POST may still have created the task, so look again before the one retry.
        const id = existing ?? (await post().catch(reload)) ?? (await post());
        console.log(`${id} ${taskRef({ id, title: argv.title })}`);
      }
      api.report();
    },
  )
  .command(
    "sections <project> [names..]",
    'Print each of the project\'s sections as "<id> <name>", after adding any of `names` it lacks (names match ignoring case); safe to rerun.',
    (command) =>
      command
        .positional("project", {
          type: "string",
          demandOption: true,
          describe: "Project name or id.",
        })
        .positional("names", {
          type: "string",
          array: true,
          default: [] as string[],
          describe: "Sections the project must have.",
        })
        .option("dry-run", dryRun),
    async (argv) => {
      const api = new Api(argv.dryRun);
      const view = await api.view({ tasks: "none" });
      const pid = projectId(view, argv.project);
      const has = (name: string) =>
        view.sections.some(
          (s) => s.projectId === pid && s.name.toLowerCase() === name.toLowerCase(),
        );
      for (const name of new Set(argv.names)) {
        const body = { projectId: pid, name };
        if (has(name) || api.skip(describeRequest("POST", "/sections", body))) continue;
        view.sections.push(await api.json<Section>("POST", "/sections", body));
      }
      for (const s of view.sections.filter((s) => s.projectId === pid))
        console.log(`${s.id} ${s.name}`);
      api.report();
    },
  )
  .command(
    "complete <tasks..>",
    'Comment "<pr>\\n<note>" on each task unless a comment already starts with the PR, then complete it; safe to rerun.',
    (command) =>
      command
        .positional("tasks", {
          type: "string",
          array: true,
          demandOption: true,
          describe: "Task ids.",
        })
        .option("pr", { type: "string", describe: "PR url, the first line of the comment." })
        .option("note", { type: "string", describe: "One line after the PR." })
        .option("dry-run", dryRun),
    async (argv) => {
      const api = new Api(argv.dryRun);
      const comment = [argv.pr, argv.note].filter(Boolean).join("\n");
      for (const task of argv.tasks) await api.complete(task, comment, argv.pr ?? comment);
      api.report();
    },
  )
  .command(
    "webhook",
    "Webhooks that POST to a URL when a human adds a task or comments. `procrastimate webhook <command> --help`.",
    (command) =>
      command
        .command(
          "register <url> [projects..]",
          "Register the URL, or register it again, and print it as JSON with its signing `secret`. A disabled hook turns back on from now; safe to rerun.",
          (sub) =>
            sub
              .positional("url", {
                type: "string",
                demandOption: true,
                describe: "HTTPS URL to POST to, such as a T3 webhook task's webhookUrl.",
              })
              .positional("projects", {
                type: "string",
                array: true,
                default: [] as string[],
                describe: "Project names or ids to watch; none watches the whole space.",
              })
              .option("section", {
                type: "string",
                array: true,
                default: [] as string[],
                describe:
                  "Only these sections (names or ids) of the one project given, judged by a subtask's root.",
              })
              .option("exclude-section", {
                type: "string",
                array: true,
                default: [] as string[],
                describe:
                  "Skip these sections (names or ids) of the one project given while keeping unsectioned tasks and other sections.",
              })
              .option("dry-run", dryRun),
          async (argv) => {
            const api = new Api(argv.dryRun);
            const view = await api.view({ tasks: "none" });
            const projectIds = argv.projects.map((p) => projectId(view, p));
            if (argv.section.length && argv.excludeSection.length)
              throw new Error("--section and --exclude-section cannot be combined");
            if ((argv.section.length || argv.excludeSection.length) && projectIds.length !== 1)
              throw new Error(
                "--section and --exclude-section need exactly one project, the one the sections are in",
              );
            const body = {
              url: argv.url,
              projectIds,
              sectionIds: argv.section.map((s) => sectionId(view, projectIds[0]!, s)),
              excludeSectionIds: argv.excludeSection.map((s) => sectionId(view, projectIds[0]!, s)),
            };
            if (!api.skip(describeRequest("POST", "/webhooks", body)))
              console.log(JSON.stringify(await api.json("POST", "/webhooks", body), null, 2));
            api.report();
          },
        )
        .command(
          "list",
          "The space's webhooks with their delivery state: `disabledAt` and `lastError` say why one stopped.",
          (sub) => sub,
          async () =>
            console.log(
              JSON.stringify(
                (await new Api().json<{ webhooks: unknown[] }>("GET", "/webhooks")).webhooks,
                null,
                2,
              ),
            ),
        )
        .command(
          "delete <id>",
          "Delete a webhook by id, from `procrastimate webhook list`.",
          (sub) =>
            sub.positional("id", { type: "string", demandOption: true }).option("dry-run", dryRun),
          async (argv) => {
            const api = new Api(argv.dryRun);
            const target = `/webhooks?id=${argv.id}`;
            if (!api.skip(describeRequest("DELETE", target))) {
              await api.call("DELETE", target);
              console.log(`deleted ${argv.id}`);
            }
            api.report();
          },
        )
        .demandCommand(1, "Choose a webhook command: register, list, or delete."),
    () => {},
  );

for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"] as const) {
  cli.command(
    `${method} <path> [body]`,
    `Raw ${method} call, printing the response body.`,
    (command) => {
      const raw = command
        .positional("path", {
          type: "string",
          demandOption: true,
          describe: "API path, such as /view.",
        })
        .positional("body", { type: "string", describe: "JSON body, or - to read it from stdin." });
      return method === "GET" ? raw : raw.option("dry-run", dryRun);
    },
    async (argv) => {
      const api = new Api(method !== "GET" && argv.dryRun === true);
      const body = argv.body === "-" ? await Bun.stdin.text() : argv.body;
      if (method !== "GET" && api.skip(describeRequest(method, argv.path, body)))
        return api.report();
      process.stdout.write(await (await api.call(method, argv.path, body)).text());
    },
  );
}

await cli.demandCommand(1, "Choose a command.").recommendCommands().parseAsync();
