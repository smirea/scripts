#!/usr/bin/env bun
import { cmd, createScript, disk, style } from "../utils/createScript";

import fs from "node:fs";
import path from "node:path";
import { env } from "node:process";

import { hideBin } from "yargs/helpers";

import { textBlock } from "../utils/textBlock";
import {
  type ActionPlan,
  bundleIdFor,
  connectGithubActions,
  describeAfterPush,
  describePlan,
  envAdditions,
  type GithubAction,
  githubActions,
  libraryPackage,
  planGithubActions,
  prepareNpm,
  scaffoldGithubActions,
  testflightBuildSettings,
} from "./github-actions";

if (!env.HOME) throw new Error("HOME is not set");

const codePath = path.join(env.HOME, "code");
const defaultLocalhostPrefixArg = "__default_localhost_prefix__";
const defaultClientPort = 3000;
const appTypes = [
  "node",
  "svelte-library",
  "client-server",
  "monorepo-swift",
  "swift",
  "empty",
  "chrome-extension",
] as const;
const repoTypes = ["public", "private", "internal", "none"] as const;
const swiftTargets = ["watch", "widgets", "watch-widgets"] as const;

type AppType = (typeof appTypes)[number];
type RepoType = (typeof repoTypes)[number];
type SwiftTarget = (typeof swiftTargets)[number];

interface ScaffoldArgs {
  name: string;
  /** The GitHub account or organization from an `owner/name` --name; the app nests under a folder named after it. */
  owner?: string;
  /** Names the account-wide resources (env-manager project, Worker, localhost, domain, default bundle id), which a generic folder name would collide in. */
  slug: string;
  bundleId: string;
  displayName: string;
  path: string;
  type: AppType;
  repo: RepoType;
  overwriteExistingRepo: boolean;
  localhost?: string;
  port?: string;
  githubActions: GithubAction[];
  swiftTargets: SwiftTarget[];
  npmName?: string;
  domain?: string;
  dryRun: boolean;
}

function normalizeArgv(argv: string[]) {
  const normalized: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i]!;
    normalized.push(value);
    if (value === "--localhost" && (!argv[i + 1] || argv[i + 1]!.startsWith("-"))) {
      normalized.push(defaultLocalhostPrefixArg);
    }
  }
  return normalized;
}

function parseIdentity(options: {
  name: string;
  slug?: string;
  bundleId?: string;
  displayName?: string;
}): Pick<ScaffoldArgs, "name" | "owner" | "slug" | "bundleId" | "displayName"> {
  const { name, owner } = parseName(options.name);
  const slug = options.slug ?? name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug))
    throw new Error(`--slug "${slug}" must be lowercase letters, numbers, and dashes`);
  const bundleId = options.bundleId ?? bundleIdFor(slug);
  if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(bundleId))
    throw new Error(`--bundle-id "${bundleId}" must be a reverse-DNS id, e.g. com.example.app`);
  return { name, owner, slug, bundleId, displayName: options.displayName ?? name };
}

function parseName(value: string): Pick<ScaffoldArgs, "name" | "owner"> {
  const parts = value.split("/");
  if (parts.length === 1) return { name: value };
  const [owner, name] = parts;
  if (
    parts.length !== 2 ||
    !owner ||
    !name ||
    !/^[A-Za-z0-9-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new Error(
      `--name "${value}" must be a folder name or owner/name, e.g. my-app or my-org/my-app`,
    );
  }
  return { owner, name };
}

const assetFilePath = (file: string) => path.join(import.meta.dir, "files", file);

function scaffoldTooling() {
  const copyTree = (from: string) => {
    for (const file of fs.readdirSync(assetFilePath(from), { recursive: true, encoding: "utf8" })) {
      if (
        path.basename(file) === ".DS_Store" ||
        fs.statSync(assetFilePath(path.join(from, file))).isDirectory()
      )
        continue;
      disk.createDir(path.dirname(file));
      disk.copyFile({ from: assetFilePath(path.join(from, file)), to: file });
    }
  };
  copyTree("tooling");
}

// Declare the reader and its Zod dependency together so each workspace can run generation.
function setupTypeScriptEnvTarget(
  directory: string,
  reader: string,
  dependencies: "dependencies" | "devDependencies",
) {
  disk.updateJsonFile(`${directory}/package.json`, (data) => ({
    ...data,
    [dependencies]: { ...data[dependencies], zod: "^4.6.7" },
  }));
  disk.updateJsonFile(".oxlintrc.json", (data) => ({
    ...data,
    ignorePatterns: [...data.ignorePatterns, `${directory}/${reader}`],
  }));
  return `# env-manager target: ${directory} format=ts path=.env.local generate=${reader}`;
}

// CI never runs env-manager, so no per-target values file exists there. A script that runs from a subdirectory, and
// xcodebuild, read the required schema defaults from the workflow's environment instead.
function workflowEnv(network: { apiPort: number; clientPort: number; apiUrl?: string }) {
  return textBlock`
		# The schema defaults that the committed readers and check scripts require. CI never runs env-manager, so no
		# per-target values file exists: scripts that run from a subdirectory and xcodebuild read these instead. Nothing
		# here is secret. A job that needs a credential takes it from a repository secret.
		env:
		  API_URL: ${network.apiUrl ?? `http://127.0.0.1:${network.apiPort}`}
		  API_PORT: ${network.apiPort}
		  WEB_PORT: ${network.clientPort}
		  APP_ENV: development

	`;
}

function scaffoldGithub(
  args: ScaffoldArgs,
  branch: string,
  hasBunScaffold: boolean,
  hasClientServer: boolean,
  clientServerNetwork?: { apiPort: number; clientPort: number },
) {
  const hasSwift = args.type === "swift" || args.type === "monorepo-swift";
  const template = (file: string) => fs.readFileSync(assetFilePath("github/" + file), "utf8");
  const indent = (content: string, spaces: number) =>
    content
      .split("\n")
      .map((line) => (line ? " ".repeat(spaces) + line : line))
      .join("\n");
  disk.createDir(".github/workflows");
  disk.copyFile({ from: assetFilePath("github/CI.md"), to: ".github/CI.md" });
  disk.copyFile({ from: assetFilePath("github/dependabot.yml"), to: ".github/dependabot.yml" });
  if (hasSwift) {
    disk.createDir(".github/scripts");
    for (const file of ["changes.ts", "swift.ts"]) {
      disk.copyFile({ from: assetFilePath("github/" + file), to: ".github/scripts/" + file });
    }
  }
  // Only the Swift jobs wait for change detection: it picks their macOS runner. The Bun jobs take seconds, so they
  // start at once and always run.
  const workflow =
    template("ci.yml") +
    [...(hasBunScaffold ? ["bun.yml"] : []), ...(hasSwift ? ["changes.yml", "swift.yml"] : [])]
      .map((file) => indent(template(file), 2))
      .join("\n");
  disk.writeFile(
    ".github/workflows/ci.yml",
    workflow
      .replaceAll("__BRANCH__", JSON.stringify(branch))
      .replaceAll("__TYPE__", args.type)
      .replaceAll("__SWIFT_DIRECTORY__", args.type === "monorepo-swift" ? "apps/ios" : ".")
      .replaceAll(
        "# __ENV__\n",
        hasClientServer
          ? workflowEnv(clientServerNetwork!) + "\n\n"
          : args.type === "svelte-library"
            ? `env:\n  WEB_PORT: ${clientServerNetwork!.clientPort}\n\n`
            : "",
      )
      .replaceAll(
        "      # __SWIFT_ENV__",
        args.type === "monorepo-swift" ? indent(template("swift-env.yml"), 6) : "",
      ),
  );
  disk.writeFile(".bun-version", Bun.version + "\n");
}

function writeReadme(
  args: ScaffoldArgs,
  hasCi: boolean,
  network?: { clientHost?: string; clientPort: number },
) {
  const template = (name: string) => fs.readFileSync(assetFilePath(`readme/${name}.md`), "utf8");
  const parts =
    args.type === "monorepo-swift"
      ? ["header", "client-server", "monorepo-swift"]
      : ["header", args.type];
  const webUrl =
    network &&
    (network.clientHost
      ? `https://${network.clientHost}`
      : `http://localhost:${network.clientPort}`);
  disk.writeFile(
    "README.md",
    parts
      .map(template)
      .join("\n")
      .replaceAll("{{APP_NAME}}", () => args.name)
      .replaceAll("{{DATE}}", new Date().toISOString().slice(0, 10))
      .replaceAll("{{TYPE}}", args.type)
      .replaceAll("{{WEB_URL}}", webUrl ?? "")
      .replaceAll("{{CI}}", hasCi ? " `.github/CI.md` describes the CI checks." : ""),
  );
  if (fs.existsSync(disk.getAbsolutePath("AGENTS.md"))) {
    const agents = fs.readFileSync(disk.getAbsolutePath("AGENTS.md"), "utf8");
    disk.writeFile(
      "AGENTS.md",
      `${agents}\n# README\n\n- \`README.md\` starts as the scaffold's placeholder. Once the project takes shape, rewrite it for this project and keep it short.\n`,
    );
  }
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function hasPathCommand(command: string) {
  return (env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => fs.existsSync(path.join(dir, command)));
}

function getInviteAiCommand(repo: string) {
  if (hasPathCommand("git-invite-ai-to-repos")) {
    return `git-invite-ai-to-repos --repos ${shellQuote(repo)}`;
  }

  const scriptPath = path.resolve(import.meta.dir, "..", "git-invite-ai-to-repos.ts");
  if (fs.existsSync(scriptPath)) {
    return `bun ${shellQuote(scriptPath)} --repos ${shellQuote(repo)}`;
  }
}

function parsePort(port: string | undefined) {
  if (!port) return;
  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65534) {
    throw new Error("--port must be an integer from 1 to 65534");
  }
  return parsedPort;
}

function getMpmAliases(): { name: string; port: number }[] {
  const output = cmd("mpm alias list --json", { stdio: "pipe", encoding: "utf8" }).toString();
  return JSON.parse(output) as { name: string; port: number }[];
}

function getNextMpmPort(): number {
  const output = cmd("mpm alias next-port", { stdio: "pipe", encoding: "utf8" }).toString().trim();
  const port = parsePort(output);
  if (!port) throw new Error(`mpm alias next-port returned an invalid port: "${output}"`);
  return port;
}

function getLocalhostPrefix(value: string) {
  const prefix = value.trim().toLowerCase();
  if (prefix === "none") return false;
  if (prefix.endsWith(".local")) {
    throw new Error("mDNS is shit, use .localhost bro trust me");
  }
  if (!/^[a-z0-9-]+$/.test(prefix)) {
    throw new Error("--localhost must contain only letters, numbers, and dashes");
  }
  return prefix;
}

function getClientServerNetworkConfig(args: ScaffoldArgs) {
  const port = parsePort(args.port);
  const localhost = args.localhost;
  const localhostPrefix = getLocalhostPrefix(
    !localhost || localhost === defaultLocalhostPrefixArg ? args.slug : localhost,
  );
  if (localhostPrefix === false) {
    const clientPort = port ?? defaultClientPort;
    const apiPort = clientPort + 1;
    return {
      apiPort,
      clientPort,
    };
  }

  const clientHost = `${localhostPrefix}.localhost`;
  const existingAliases = getMpmAliases();
  let existingPort: number | undefined;
  if (args.overwriteExistingRepo) {
    existingPort = parsePort(
      existingAliases.find((alias) => alias.name === localhostPrefix)?.port.toString(),
    );
    if (existingPort && port && port !== existingPort)
      throw new Error(`Existing mpm alias "${localhostPrefix}" uses port ${existingPort}`);
  }
  const clientPort = existingPort ?? port ?? getNextMpmPort();
  const apiPort = clientPort + 1;
  return {
    apiPort,
    aliasName: localhostPrefix,
    clientHost,
    clientPort,
    needsAliasSetup: !existingPort,
  };
}

// Each optional target's objects live in files/swift/targets/<target>/objects.pbxproj under ids that start with its
// letter; the suffixes below are the ones the base project's lists reference.
const swiftTargetParts: Record<SwiftTarget, { letter: string; embeddedIn: "App" | "Watch" }> = {
  watch: { letter: "B", embeddedIn: "App" },
  widgets: { letter: "C", embeddedIn: "App" },
  "watch-widgets": { letter: "D", embeddedIn: "Watch" },
};

/** The targets to scaffold, in project order. A watch's widgets need the watch app that embeds them. */
function resolveSwiftTargets(args: Pick<ScaffoldArgs, "type" | "swiftTargets">): SwiftTarget[] {
  const requested = new Set(args.swiftTargets);
  if (!requested.size) return [];
  if (args.type !== "swift" && args.type !== "monorepo-swift")
    throw new Error(`--swift-targets needs --type swift or monorepo-swift, not ${args.type}`);
  if (requested.has("watch-widgets")) requested.add("watch");
  return swiftTargets.filter((target) => requested.has(target));
}

function swiftTargetProject(targets: SwiftTarget[], plan: ActionPlan | undefined) {
  const id = (target: SwiftTarget, suffix: string) =>
    swiftTargetParts[target].letter.padEnd(24 - suffix.length, "0") + suffix;
  const list = (ids: string[]) => ids.map((entry) => ", " + entry).join("");
  const embeddedIn = (parent: "App" | "Watch") =>
    targets.filter((target) => swiftTargetParts[target].embeddedIn === parent);
  // The objects go in first: they hold the watch's tokens.
  return {
    __EXTRA_OBJECTS__: targets
      .map((target) =>
        fs.readFileSync(assetFilePath(`swift/targets/${target}/objects.pbxproj`), "utf8"),
      )
      .join("")
      .trim(),
    __EXTRA_TARGETS__: list(targets.map((target) => id(target, "01"))),
    __EXTRA_GROUPS__: list(targets.map((target) => id(target, "06"))),
    __EXTRA_PRODUCTS__: list(targets.map((target) => id(target, "02"))),
    __APP_EMBED_PHASES__: list(embeddedIn("App").map((target) => id(target, "0B"))),
    __APP_DEPENDENCIES__: list(embeddedIn("App").map((target) => id(target, "0E"))),
    __WATCH_EMBED_PHASES__: list(embeddedIn("Watch").map((target) => id(target, "0B"))),
    __WATCH_DEPENDENCIES__: list(embeddedIn("Watch").map((target) => id(target, "0E"))),
    __WATCH_APP_ICON__: plan?.testflight ? "ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;" : "",
  };
}

function scaffoldSwift(args: ScaffoldArgs, plan: ActionPlan | undefined, directory = ".") {
  const target = (file: string) => path.join(directory, file);
  const runner = "scripts/run";
  const hasConfig = directory !== ".";
  disk.createDir(directory);
  // A standalone app gets the shared root README instead.
  const files = [
    ".gitignore",
    "AGENTS.md",
    "Package.swift",
    ...(directory === "." ? [] : ["README.md"]),
  ];
  for (const file of files) {
    const template = fs.readFileSync(assetFilePath("swift/" + file), "utf8");
    disk.writeFile(
      target(file),
      template
        .replaceAll("{{APP_NAME}}", () => args.name)
        .replaceAll("__PACKAGE_NAME__", () => JSON.stringify(args.name)),
    );
  }
  for (const folder of ["Sources", "App.xcodeproj"]) {
    disk.copyDir({ from: assetFilePath("swift/" + folder), to: target(folder) });
  }
  disk.createDir(target(path.dirname(runner)));
  disk.copyFile({ from: assetFilePath("swift/scripts/run"), to: target(runner) });
  fs.chmodSync(disk.getAbsolutePath(target(runner)), 0o755);
  const targets = resolveSwiftTargets(args);
  for (const extra of targets) {
    const folder = `swift/targets/${extra}`;
    for (const sub of ["Sources", "Config"]) {
      if (fs.existsSync(assetFilePath(`${folder}/${sub}`)))
        disk.copyDir({ from: assetFilePath(`${folder}/${sub}`), to: target(sub) });
    }
  }
  if (plan?.testflight && targets.includes("watch")) {
    const icons = target("Sources/Watch/Assets.xcassets");
    disk.copyDir({ from: assetFilePath("github-actions/testflight/Assets.xcassets"), to: icons });
    const contents = `${icons}/AppIcon.appiconset/Contents.json`;
    disk.writeFile(
      contents,
      fs
        .readFileSync(disk.getAbsolutePath(contents), "utf8")
        .replace('"platform": "ios"', '"platform": "watchos"'),
    );
  }
  const projectFile = target("App.xcodeproj/project.pbxproj");
  let template = fs.readFileSync(disk.getAbsolutePath(projectFile), "utf8");
  for (const [token, value] of Object.entries(swiftTargetProject(targets, plan)))
    template = template.replaceAll(token, () => value);
  disk.writeFile(
    projectFile,
    template
      .replaceAll("__APP_NAME__", () => JSON.stringify(args.displayName))
      .replaceAll("__BUNDLE_ID__", () => args.bundleId)
      .replaceAll("__TESTFLIGHT_BUILD_SETTINGS__", testflightBuildSettings(plan))
      .replaceAll("__CONFIG_GROUP_CHILD__", hasConfig ? "A00000000000000000000016, " : "")
      .replaceAll(
        "__CONFIG_FILE_REFERENCE__",
        hasConfig
          ? 'A00000000000000000000016 = { isa = PBXFileReference; lastKnownFileType = text.xcconfig; path = Config/Base.xcconfig; sourceTree = "<group>"; };'
          : "",
      )
      .replaceAll(
        "__CONFIG_REFERENCE__",
        hasConfig ? "baseConfigurationReference = A00000000000000000000016;" : "",
      )
      .replaceAll(
        "__CONFIG_BUILD_SETTINGS__",
        hasConfig ? "INFOPLIST_FILE = Config/Info.plist;" : "",
      )
      .replaceAll("__CHECK_ENV_PHASE_REFERENCE__", hasConfig ? "A000000000000000000000E1, " : "")
      .replaceAll(
        "__CHECK_ENV_PHASE__",
        hasConfig
          ? 'A000000000000000000000E1 = { isa = PBXShellScriptBuildPhase; alwaysOutOfDate = 1; buildActionMask = 2147483647; files = (); inputPaths = ("$(SRCROOT)/Config/check-env.sh"); name = "Check environment"; outputPaths = (); runOnlyForDeploymentPostprocessing = 0; shellPath = /bin/sh; shellScript = "\\"$SRCROOT/Config/check-env.sh\\"\\n"; };'
          : "",
      ),
  );
  if (directory !== ".") {
    for (const file of ["README", "AGENTS"]) {
      const content = fs.readFileSync(disk.getAbsolutePath(target(`${file}.md`)), "utf8");
      disk.writeFile(
        target(`${file}.md`),
        content + fs.readFileSync(assetFilePath(`monorepo-swift/${file}.ios.md`), "utf8"),
      );
    }
    disk.copyDir({ from: assetFilePath("monorepo-swift/Config"), to: target("Config") });
    disk.copyFile({
      from: assetFilePath("monorepo-swift/Environment.swift"),
      to: target("Sources/App/Environment.swift"),
    });
  }
}

const placeholderPattern = /__[A-Z][A-Z0-9_]*__|\{\{[A-Z][A-Z0-9_]*\}\}/g;
const binaryExtensions = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".icns",
  ".webp",
  ".pdf",
  ".woff",
  ".woff2",
]);

function assertNoUnreplacedTokens(directory: string) {
  const hits: string[] = [];
  for (const rel of fs.readdirSync(directory, { recursive: true, encoding: "utf8" })) {
    if (rel.startsWith(".git/") || rel.startsWith("node_modules/")) continue;
    const full = path.join(directory, rel);
    if (fs.lstatSync(full).isDirectory()) continue;
    if (binaryExtensions.has(path.extname(rel).toLowerCase())) continue;
    const content = fs.readFileSync(full, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const match of lines[i]!.matchAll(placeholderPattern)) {
        hits.push(`  ${rel}:${i + 1}: ${match[0]}`);
      }
    }
  }
  if (hits.length) {
    throw new Error(`Unreplaced template placeholders in scaffolded output:\n${hits.join("\n")}`);
  }
}

function scaffoldApp(args: ScaffoldArgs) {
  const root = path.resolve(args.path, args.owner ?? "", args.name);
  const repository = args.owner ? `${args.owner}/${args.name}` : args.name;
  const hasClientServer = args.type === "client-server" || args.type === "monorepo-swift";
  const hasWeb = hasClientServer || args.type === "svelte-library";
  const hasBunScaffold = args.type !== "swift" && args.type !== "empty";
  const hasCi = args.type !== "empty";
  resolveSwiftTargets(args);

  const dependencies: string[] = ["es-toolkit"];
  const devDependencies: string[] = ["@types/bun", "lefthook", "oxlint", "typescript"];

  console.log(style.header("create root"));
  const overwriteExistingRepo = args.overwriteExistingRepo;
  if (overwriteExistingRepo && args.repo === "none") {
    throw new Error("--overwrite-existing-repo cannot be used with --repo none");
  }
  if (
    overwriteExistingRepo &&
    (args.name === "." || args.name === ".." || path.basename(args.name) !== args.name)
  ) {
    throw new Error("--name must be a folder name when using --overwrite-existing-repo");
  }
  if (fs.existsSync(root) && !overwriteExistingRepo)
    throw new Error(`root "${root}" already exists`);
  const existingRepo: { sshUrl: string; defaultBranchRef: { name: string } | null } | undefined =
    overwriteExistingRepo
      ? JSON.parse(
          cmd(`gh repo view ${shellQuote(repository)} --json sshUrl,defaultBranchRef`, {
            stdio: "pipe",
            encoding: "utf8",
          }).toString(),
        )
      : undefined;
  const clientServerNetwork = hasWeb ? getClientServerNetworkConfig(args) : undefined;
  if (args.type === "svelte-library") libraryPackage(args);
  const branch = existingRepo?.defaultBranchRef?.name ?? "master";
  const plan = planGithubActions({
    actions: args.githubActions,
    name: args.name,
    slug: args.slug,
    displayName: args.displayName,
    bundleId: args.bundleId,
    type: args.type,
    repo: args.repo,
    branch,
    owner: args.owner ?? existingRepo?.sshUrl.match(/github\.com[:/]([^/]+)\//)?.[1],
    overwrite: overwriteExistingRepo,
    npmName: args.npmName,
    domain: args.domain,
  });
  const hasEnv = hasWeb || !!plan?.secrets.length;

  if (args.dryRun) {
    console.log(
      `[dry-run] Would ${overwriteExistingRepo ? "replace and scaffold" : "scaffold"} ${root}`,
    );
    console.log(`[dry-run] Type: ${args.type}, branch: ${branch}, CI: ${hasCi ? "yes" : "no"}`);
    if (clientServerNetwork) {
      const host = clientServerNetwork.clientHost
        ? `https://${clientServerNetwork.clientHost} -> ${clientServerNetwork.clientPort}${clientServerNetwork.needsAliasSetup ? ` (would run mpm alias set ${clientServerNetwork.aliasName} ${clientServerNetwork.clientPort})` : " (reuse existing mpm alias)"}`
        : `http://localhost:${clientServerNetwork.clientPort}`;
      console.log(
        `[dry-run] Network: UI ${host}${hasClientServer ? ", API port " + clientServerNetwork.apiPort : ""}`,
      );
    }
    if (args.repo === "none") {
      console.log("[dry-run] GitHub: none (local git repo only)");
    } else if (existingRepo) {
      console.log(`[dry-run] GitHub: force-push to ${existingRepo.sshUrl} (${branch})`);
    } else {
      console.log(
        `[dry-run] GitHub: create ${args.repo} repo ${repository}, watch all activity, delete merged PR branches, and invite AI collaborator`,
      );
    }
    const extraTargets = resolveSwiftTargets(args);
    if (extraTargets.length)
      console.log(`[dry-run] Swift targets: App, ${extraTargets.join(", ")}`);
    if (args.type === "swift" || args.type === "monorepo-swift")
      console.log(`[dry-run] iOS: "${args.displayName}" (${args.bundleId})`);
    if (hasEnv) console.log(`[dry-run] env-manager project: ${args.slug}`);
    for (const line of plan ? describePlan(plan) : []) console.log(`[dry-run] ${line}`);
    return;
  }

  if (overwriteExistingRepo) fs.rmSync(root, { recursive: true, force: true });
  disk.setRoot(root);
  disk.createDir(".");
  if (args.type === "swift") {
    disk.copyFile({
      from: assetFilePath("swift/vscode.code-workspace"),
      to: args.name + ".code-workspace",
    });
  } else if (hasBunScaffold) {
    for (const file of ["gitignore", "lefthook.yml", ".oxlintrc.json", "vscode.code-workspace"]) {
      const destination =
        file === "gitignore"
          ? ".gitignore"
          : file === "vscode.code-workspace"
            ? args.name + ".code-workspace"
            : file;
      disk.copyFile({ from: assetFilePath(file), to: destination });
    }
    disk.copyFile({
      from: assetFilePath(
        hasClientServer
          ? "client-server/tsconfig.json"
          : args.type === "svelte-library"
            ? "svelte-library/tsconfig.json"
            : "tsconfig.json",
      ),
      to: "tsconfig.json",
    });
    const swiftJob = textBlock`
			# Core's tests run on the Mac with no simulator. The first run in a new worktree also compiles the package.
			- name: swift-test
			  root: apps/ios/
			  glob: '*.swift'
			  run: unset $(git rev-parse --local-env-vars); [ ! -d Tests ] || swift test
		`;
    disk.writeFile(
      "lefthook.yml",
      fs
        .readFileSync(disk.getAbsolutePath("lefthook.yml"), "utf8")
        .replace(/^( *)# __SWIFT_JOB__\n/m, (_, indent: string) =>
          args.type === "monorepo-swift" ? swiftJob.replaceAll(/^/gm, indent) + "\n" : "",
        ),
    );
  }
  cmd.setCWD(root);

  if (hasBunScaffold) {
    disk.writeJsonFile("package.json", {
      name: args.name,
      private: true,
      packageManager: `bun@${Bun.version}`,
      scripts: {
        postinstall: "[ ! -d .git ] || lefthook install",
        lint: "oxlint --fix",
        "lint:ci": "oxlint",
        typecheck: "bun check",
        test: "bun test --pass-with-no-tests",
      },
    });
  }

  switch (args.type) {
    case "empty":
      break;
    case "node": {
      disk.copyFile({ from: assetFilePath("AGENTS.node.md"), to: "AGENTS.md" });
      const src = path.join(root, "src");
      disk.createDir(src);
      disk.writeFile("src/index.ts", `console.log("Hello, ${args.name}!");\n`);
      disk.updateJsonFile("package.json", (data) => ({
        ...data,
        scripts: {
          ...data.scripts,
          dev: "bun --watch src/index.ts",
          build: "bun build src/index.ts --target bun --outdir dist",
        },
      }));
      // A published library carries no runtime dependencies it never imports.
      if (plan?.npm) dependencies.length = 0;
      else dependencies.push("lodash", "kill-port-process");
      if (plan?.npm) devDependencies.push("@changesets/cli");
      break;
    }
    case "svelte-library": {
      const { name, directory } = libraryPackage(args);
      const network = clientServerNetwork!;
      const additions = envAdditions(plan, true);
      disk.copyFile({ from: assetFilePath("svelte-library/AGENTS.md"), to: "AGENTS.md" });
      disk.copyDir({ from: assetFilePath("svelte-library/library"), to: directory });
      disk.copyDir({ from: assetFilePath("svelte-library/web"), to: "apps/web" });
      for (const file of ["tsconfig.json", "src/app.html", "src/app.d.ts", "src/vite-env.d.ts"]) {
        disk.copyFile({
          from: assetFilePath("client-server/apps/web/" + file),
          to: "apps/web/" + file,
        });
      }
      const page = "apps/web/src/routes/+page.svelte";
      disk.writeFile(
        page,
        fs.readFileSync(disk.getAbsolutePath(page), "utf8").replaceAll("__PACKAGE__", name),
      );
      disk.updateJsonFile(`${directory}/package.json`, (data) => ({ name, ...data }));
      disk.updateJsonFile("apps/web/package.json", (data) => ({
        ...data,
        dependencies: { [name]: "workspace:*" },
      }));
      disk.writeFile(
        ".env",
        textBlock`
        # env-manager: ${args.slug}
        ${additions.header || "# env-manager local:true"}
        ${setupTypeScriptEnvTarget("apps/web", "env.ts", "devDependencies")}

        # env-manager targets: apps/web
        WEB_PORT=${network.clientPort} # {int:min(1),max(65535)}
        WEB_HOST=${network.clientHost ?? ""} # {optional string}
        ${additions.body ? "\n" + additions.body : ""}
      `,
      );
      disk.updateJsonFile("package.json", (data) => ({
        ...data,
        type: "module",
        workspaces: ["apps/*", "packages/*"],
        scripts: {
          ...data.scripts,
          dev: `bun run lib:build && concurrently --raw -k -s first "bun --filter ${name} dev" "bun --filter @repo/web dev --host 127.0.0.1"`,
          build: "bun run web:build",
          "env:generate": "env-manager gen --local",
          test: "bun test --pass-with-no-tests --path-ignore-patterns='**/dist/**'",
          "lib:build": `bun --filter ${name} build`,
          "web:build": "bun run lib:build && bun --filter @repo/web build",
          "web:preview": "bun --filter @repo/web preview",
          typecheck: `bun run lib:build && bun --filter ${name} check && bun --filter @repo/web check && bun check`,
        },
        devDependencies: {
          "@types/bun": "^1.4.5",
          "@types/node": "^26.6.12",
          concurrently: "^10.0.7",
          lefthook: "^2.2.2",
          oxlint: "^1.95.0",
          typescript: "^6.0.3",
        },
      }));
      break;
    }
    case "client-server":
    case "monorepo-swift": {
      const network = clientServerNetwork!;
      const hasIos = args.type === "monorepo-swift";
      disk.copyFile({ from: assetFilePath("client-server/AGENTS.md"), to: "AGENTS.md" });
      console.log(style.header("create server"));
      disk.copyDir({ from: assetFilePath("client-server/apps/server"), to: "apps/server" });
      console.log(style.header("create web"));
      disk.copyDir({ from: assetFilePath("client-server/apps/web"), to: "apps/web" });
      console.log(style.header("create shared"));
      disk.copyDir({ from: assetFilePath("client-server/packages/shared"), to: "packages/shared" });
      const additions = envAdditions(plan, true);
      disk.writeFile(
        ".env",
        textBlock`
					# env-manager: ${args.slug}
					${plan?.secrets.length ? additions.header : "# env-manager local:true"}
					${setupTypeScriptEnvTarget("apps/web", "env.ts", "devDependencies")}
					${setupTypeScriptEnvTarget("apps/server", "src/env.ts", "dependencies")}
					${hasIos ? "# env-manager target: apps/ios format=swift path=Config/LocalSecrets.xcconfig generate=Config/check-env.sh" : ""}

					${hasIos ? "# env-manager targets: apps/web,apps/ios\nAPI_URL=http://127.0.0.1:" + network.apiPort + " # {url}\n\n# env-manager targets: apps/web" : "# env-manager targets: apps/web\nAPI_URL=http://127.0.0.1:" + network.apiPort + " # {url}"}
					WEB_PORT=${network.clientPort} # {int:min(1),max(65535)}
					WEB_HOST=${network.clientHost ?? ""} # {optional string}

					# env-manager targets: apps/server
					API_PORT=${network.apiPort} # {int:min(1),max(65535)}
					# \`production\` in env-manager prod. apps/server/src/config.ts requires production-only secrets.
					APP_ENV=development # {string:format(/^(development|production)$/)}
					${additions.body ? "\n" + additions.body : ""}
				`,
      );
      disk.updateJsonFile("package.json", (data) => ({
        ...data,
        type: "module",
        workspaces: ["apps/*", "packages/*"],
        scripts: {
          build: "bun --filter @repo/web build && bun --filter @repo/server build",
          dev: 'concurrently --raw -k -s first "bun --filter @repo/server dev" "bun --filter @repo/web dev --host 127.0.0.1"',
          "env:generate": "env-manager gen --local",
          lint: "oxlint --fix",
          "lint:ci": "oxlint",
          postinstall: "[ ! -d .git ] || lefthook install",
          "server:dev": "bun --filter @repo/server dev",
          "server:start": "bun --filter @repo/server start",
          "server:typecheck": "bun --filter @repo/server typecheck",
          start: "bun --filter @repo/server start",
          ...(hasIos ? { "start:ios": "bun apps/ios/scripts/run" } : {}),
          test: "bun test --pass-with-no-tests",
          typecheck:
            "bun --filter @repo/web check && bun --filter @repo/server typecheck && bun check",
          "web:build": "bun --filter @repo/web build",
          "web:check": "bun --filter @repo/web check",
          "web:dev": "bun --filter @repo/web dev --host 127.0.0.1",
          "web:preview": "bun --filter @repo/web preview",
        },
        devDependencies: {
          "@types/node": "^26.6.6",
          "@types/bun": "^1.4.5",
          concurrently: "^10.0.7",
          lefthook: "^2.2.2",
          oxlint: "^1.95.0",
          // Bun's isolated installs hoist this version to every package without its own, and svelte-check refuses TypeScript 7.0
          // as `typescript`. svelte-check-native type-checks with TypeScript 7 from @repo/web's `@typescript/native`; `bun check` bundles its own.
          typescript: "^6.0.3",
        },
      }));
      if (hasIos) {
        scaffoldSwift(args, plan, "apps/ios");
        const content = fs.readFileSync(disk.getAbsolutePath("AGENTS.md"), "utf8");
        disk.writeFile(
          "AGENTS.md",
          content + "\n" + fs.readFileSync(assetFilePath("monorepo-swift/AGENTS.md"), "utf8"),
        );
      }
      break;
    }
    case "swift":
      scaffoldSwift(args, plan);
      if (plan?.secrets.length) {
        const additions = envAdditions(plan, false);
        disk.writeFile(
          ".env",
          // Only `run` and `sync` read these values, so nothing generates a reader for them.
          `# env-manager: ${args.slug}\n# env-manager format: ts\n# env-manager generate: none\n${additions.header}\n\n${additions.body}\n`,
        );
        disk.writeFile(
          ".gitignore",
          fs.readFileSync(disk.getAbsolutePath(".gitignore"), "utf8") + ".env.local\n",
        );
      }
      break;
    case "chrome-extension": {
      for (const file of ["AGENTS.md", "tsconfig.json", "wxt.config.ts"]) {
        disk.copyFile({ from: assetFilePath("chrome-extension/" + file), to: file });
      }
      disk.copyDir({ from: assetFilePath("chrome-extension/src"), to: "src" });
      const popup = "src/entrypoints/popup/index.html";
      disk.writeFile(
        popup,
        fs
          .readFileSync(disk.getAbsolutePath(popup), "utf8")
          .replaceAll("{{APP_NAME}}", () => args.name),
      );
      disk.writeFile(
        ".gitignore",
        fs.readFileSync(disk.getAbsolutePath(".gitignore"), "utf8") + "\n# WXT\n.output\n.wxt\n",
      );
      disk.updateJsonFile(".oxlintrc.json", (data) => ({
        ...data,
        ignorePatterns: [...data.ignorePatterns, ".output", ".wxt"],
      }));
      disk.updateJsonFile("package.json", (data) => ({
        ...data,
        version: "0.1.0",
        type: "module",
        scripts: {
          ...data.scripts,
          postinstall: "wxt prepare && ([ ! -d .git ] || lefthook install)",
          typecheck: "svelte-check-native --tsconfig ./tsconfig.json && bun check",
          dev: "wxt",
          "dev:firefox": "wxt -b firefox",
          build: "wxt build",
          zip: "wxt zip",
        },
      }));
      dependencies.push("phosphor-svelte", "svelte");
      // svelte-check refuses TypeScript 7.0 as `typescript`; it type-checks with TypeScript 7 as `@typescript/native`.
      devDependencies.splice(devDependencies.indexOf("typescript"), 1, "typescript@^6");
      devDependencies.push(
        "@typescript/native@npm:typescript@^7",
        "@tailwindcss/vite",
        "@wxt-dev/module-svelte",
        "svelte-check-native",
        "tailwindcss",
        "web-ext",
        "wxt",
      );
      break;
    }
    default:
      throw new Error(`Invalid type: ${args.type}`);
  }

  if (clientServerNetwork?.clientHost && clientServerNetwork.aliasName) {
    const { aliasName, clientHost, clientPort } = clientServerNetwork;
    const agentsContent = fs.readFileSync(disk.getAbsolutePath("AGENTS.md"), "utf8");
    disk.writeFile(
      "AGENTS.md",
      `${agentsContent}\n- Local web host: https://${clientHost} -> ${clientPort} (managed by \`mpm\`${hasClientServer ? "; browser API calls use the /api proxy" : ""}).\n`,
    );
    if (clientServerNetwork.needsAliasSetup)
      cmd(
        `mpm alias set ${shellQuote(aliasName)} ${clientPort} --project ${shellQuote(root)} --machine all`,
      );
  }
  if (hasBunScaffold) {
    disk.writeFile(
      "AGENTS.md",
      fs.readFileSync(disk.getAbsolutePath("AGENTS.md"), "utf8") +
        "\n" +
        fs.readFileSync(assetFilePath("AGENTS.checks.md"), "utf8"),
    );
  }
  writeReadme(args, hasCi, clientServerNetwork);
  if (hasBunScaffold) {
    scaffoldTooling();
  }
  if (hasCi) scaffoldGithub(args, branch, hasBunScaffold, hasClientServer, clientServerNetwork);
  if (plan) {
    const productionNetwork = clientServerNetwork && {
      ...clientServerNetwork,
      apiUrl: plan.cloudflare ? `https://${plan.cloudflare.domain}` : undefined,
    };
    scaffoldGithubActions(plan, {
      workflowEnv: args.type === "monorepo-swift" ? workflowEnv(productionNetwork!) : undefined,
    });
  }
  assertNoUnreplacedTokens(root);

  // Before installing: the postinstall's `lefthook install` needs the repository.
  cmd(`git init -b ${shellQuote(branch)}`);
  if (hasWeb) {
    cmd("bun install");
    if (plan?.cloudflare) cmd("bun add -D wrangler");
    if (plan?.npm) cmd("bun add -D @changesets/cli");
  } else if (hasBunScaffold) {
    if (dependencies.length)
      cmd("bun add --ignore-scripts " + Array.from(new Set(dependencies)).sort().join(" "));
    if (devDependencies.length)
      cmd("bun add -D " + Array.from(new Set(devDependencies)).sort().join(" "));
  }

  // Generation runs each reader, so its workspace must already have Zod installed.
  if (hasEnv) {
    // `init --local` would write local:true, which keeps a project that deploys out of storage.
    if (!plan?.secrets.length) cmd("env-manager init --local");
    cmd("env-manager gen --local");
  }
  if (hasBunScaffold) {
    cmd("bun run lint");
    cmd("bun run typecheck");
  }
  cmd("git add -A");
  cmd('git commit -m "initial setup with setup-new-app"');
  if (args.repo !== "none") {
    if (plan) prepareNpm(plan);
    if (existingRepo) {
      cmd(`git remote add origin ${shellQuote(existingRepo.sshUrl)}`);
    } else {
      cmd(`gh repo create ${shellQuote(repository)} --${args.repo} --source=. --remote=origin`);
      cmd(
        "GH_REPO= gh api --silent -X PUT 'repos/{owner}/{repo}/subscription' -F subscribed=true -F ignored=false",
      );
      cmd("GH_REPO= gh repo edit --delete-branch-on-merge");
    }
    const manual = plan ? connectGithubActions(plan, { interactive: !!process.stdin.isTTY }) : [];
    cmd(`git push ${overwriteExistingRepo ? "--force " : ""}-u origin ${shellQuote(branch)}`);
    if (!overwriteExistingRepo) {
      const inviteAiCommand = getInviteAiCommand(repository);
      if (inviteAiCommand) cmd(inviteAiCommand);
    }
    if (plan) {
      console.log(style.header("github actions"));
      for (const line of describeAfterPush(plan)) console.log(line);
      if (manual.length) {
        console.log(style.header("left for you"));
        for (const step of manual) console.log(`- ${step}`);
      }
    }
  }
}

if (import.meta.main) {
  await createScript("setup-new-app", normalizeArgv(hideBin(process.argv)))
    .command(
      "$0",
      "Scaffold an app from the shared templates",
      (command) =>
        command
          .option("name", {
            alias: "n",
            type: "string",
            demandOption: true,
            describe:
              "folder and app name; owner/name creates the GitHub repo under that account or organization and nests the folder at <path>/owner/name",
          })
          .option("slug", {
            type: "string",
            describe:
              "name for account-wide resources: env-manager project, Cloudflare Worker, default localhost, domain, npm name and bundle id (default: name)",
          })
          .option("bundle-id", {
            type: "string",
            describe: "iOS bundle id for swift and monorepo-swift (default: com.stefan.<slug>)",
          })
          .option("display-name", {
            type: "string",
            describe: "app name on the home screen and in App Store Connect (default: name)",
          })
          .option("path", {
            alias: "p",
            type: "string",
            default: codePath,
            describe: "parent folder for the new app",
          })
          .option("type", {
            alias: "t",
            type: "string",
            choices: appTypes,
            default: "client-server" as AppType,
            describe: "scaffold template type",
          })
          .option("repo", {
            alias: "g",
            type: "string",
            choices: repoTypes,
            default: "public" as RepoType,
            describe:
              "GitHub repo type (new repos watch all activity and auto-delete merged PR branches)",
          })
          .option("overwrite-existing-repo", {
            type: "boolean",
            default: false,
            describe:
              "replace the local app folder and force-push fresh history to an existing GitHub repo",
          })
          .option("localhost", {
            type: "string",
            describe:
              'mpm alias prefix for web apps, defaults to slug; generated host uses .localhost (and .<machine>.<domain>); use "none" to disable',
          })
          .option("port", {
            type: "string",
            describe: "web port; templates with an API use the next port for it",
          })
          .option("github-actions", {
            type: "string",
            array: true,
            choices: githubActions,
            default: [] as GithubAction[],
            describe:
              "release workflows with credentials: npm-publish (node or web templates), testflight (swift, monorepo-swift), cloudflare-deploy (web templates)",
          })
          .option("swift-targets", {
            type: "string",
            array: true,
            choices: swiftTargets,
            default: [] as SwiftTarget[],
            describe:
              "extra Xcode targets the app embeds (type swift, monorepo-swift): watch (watchOS app), widgets (iOS WidgetKit extension), watch-widgets (watch complications; adds watch)",
          })
          .option("npm-name", {
            type: "string",
            describe:
              "package name for svelte-library or npm-publish (default: @stefan.inc/<slug>)",
          })
          .option("domain", {
            type: "string",
            describe: "custom domain for cloudflare-deploy (default: <slug>.stf.lol)",
          })
          .option("dry-run", {
            type: "boolean",
            default: false,
            describe:
              "validate inputs and print planned writes without changing disk, mpm aliases, npm, App Store Connect, or GitHub",
          }),
      (argv) => {
        scaffoldApp({
          ...parseIdentity(argv),
          path: argv.path,
          type: argv.type as AppType,
          repo: argv.repo as RepoType,
          overwriteExistingRepo: argv.overwriteExistingRepo,
          localhost: argv.localhost,
          port: argv.port,
          githubActions: argv.githubActions as GithubAction[],
          swiftTargets: argv.swiftTargets as SwiftTarget[],
          npmName: argv.npmName,
          domain: argv.domain,
          dryRun: argv.dryRun,
        });
      },
    )
    .parseAsync();
}
