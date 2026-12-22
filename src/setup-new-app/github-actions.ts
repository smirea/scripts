import { cmd, disk } from "../utils/createScript";

import fs from "node:fs";
import path from "node:path";

import { textBlock } from "../utils/textBlock";

export const githubActions = ["npm-publish", "testflight", "cloudflare-deploy"] as const;
export type GithubAction = (typeof githubActions)[number];

const appleTeamId = "FNYFHG5SV7";
const npmScope = "@stefan.inc";
const cloudflareZone = "stf.lol";
const licenseHolder = "Stefan Mirea";

const supportedTypes: Record<GithubAction, readonly string[]> = {
  "npm-publish": ["node", "svelte-library", "client-server", "monorepo-swift"],
  testflight: ["swift", "monorepo-swift"],
  "cloudflare-deploy": ["svelte-library", "client-server", "monorepo-swift"],
};

// Shared with the owner's other apps through env-manager's global defaults, never typed in per project.
const repositorySecrets: Partial<Record<GithubAction, { names: string[]; comment: string }>> = {
  "cloudflare-deploy": {
    names: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
    comment: "Deploy credentials for the deploy job and `bun run deploy`. Never Worker bindings.",
  },
  testflight: {
    names: ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY_B64"],
    comment:
      "App Store Connect team API key for scripts/archive. ASC_PRIVATE_KEY_B64 is AuthKey_<id>.p8 base64 on one line.",
  },
};

export function bundleIdFor(slug: string) {
  return `com.stefan.${slug}`;
}

export function libraryPackage(options: { slug: string; npmName?: string; type: string }) {
  const name = options.npmName ?? `${npmScope}/${options.slug}`;
  if (!/^(@[a-z0-9][a-z0-9-._]*\/)?[a-z0-9][a-z0-9-._]*$/.test(name))
    throw new Error(`"${name}" is not a valid npm package name. Pass --npm-name.`);
  if (options.type === "svelte-library" && name === "@repo/web")
    throw new Error("The demo uses @repo/web. Pass --npm-name with a different name.");
  const folder = options.type === "svelte-library" ? name.split("/").at(-1) : options.slug;
  return { name, directory: options.type === "node" ? "." : `packages/${folder}` };
}

function probe(args: string[], cwd?: string) {
  const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, stdout: result.stdout.toString().trim() };
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export interface ActionPlan {
  actions: GithubAction[];
  displayName: string;
  type: string;
  branch: string;
  repository: string;
  secrets: string[];
  npm?: { name: string; exists: boolean; directory: string };
  cloudflare?: { domain: string; worker: string };
  testflight?: { bundleId: string; swiftDirectory: string; appExists: boolean };
}

/**
 * Everything that can rule a run out is checked here, before anything is written: an action the scaffold type cannot
 * use, a shared secret missing from env-manager, or an npm name someone already holds.
 */
export function planGithubActions(options: {
  actions: GithubAction[];
  name: string;
  slug: string;
  displayName: string;
  bundleId: string;
  type: string;
  repo: string;
  branch: string;
  owner?: string;
  overwrite: boolean;
  npmName?: string;
  domain?: string;
}): ActionPlan | undefined {
  const actions = [...new Set(options.actions)];
  if (!actions.length) return;
  for (const action of actions) {
    if (!supportedTypes[action].includes(options.type))
      throw new Error(
        `--github-actions ${action} needs --type ${supportedTypes[action].join(" or ")}, not ${options.type}`,
      );
  }
  if (options.repo === "none")
    throw new Error("--github-actions needs a GitHub repo; drop --repo none");

  const owner = options.owner ?? probe(["gh", "api", "user", "--jq", ".login"]).stdout;
  if (!owner) throw new Error("Cannot read the GitHub user. Run gh auth login, then retry.");

  const secrets = actions.flatMap((action) => repositorySecrets[action]?.names ?? []);
  const missing = secrets.filter((secret) => !probe(["env-manager", "global", "get", secret]).ok);
  if (missing.length)
    throw new Error(
      [
        `env-manager's global defaults lack ${missing.join(", ")}, which --github-actions copies into the new project.`,
        "Copy them from a project that has them, for example:",
        `  cd ~/code/velocipod && env-manager run --env prod --only ${missing.join(",")} -- bash -c 'for n in ${missing.join(" ")}; do env-manager global set "$n" "\${!n}"; done'`,
      ].join("\n"),
    );

  const plan: ActionPlan = {
    actions,
    displayName: options.displayName,
    type: options.type,
    branch: options.branch,
    repository: `${owner}/${options.name}`,
    secrets,
  };

  if (actions.includes("npm-publish")) {
    const { name, directory } = libraryPackage(options);
    if (directory === "packages/shared" && options.type !== "svelte-library")
      throw new Error("packages/shared is private. Pass --slug to choose another SDK directory.");
    const exists = probe(["npm", "view", name, "name"]).ok;
    if (exists && !options.overwrite)
      throw new Error(`${name} already exists on npm. Pass --npm-name with a free name.`);
    plan.npm = { name, exists, directory };
  }
  if (actions.includes("cloudflare-deploy")) {
    const worker = options.slug;
    plan.cloudflare = { domain: options.domain ?? `${worker}.${cloudflareZone}`, worker };
  }
  if (actions.includes("testflight")) {
    const { bundleId } = options;
    const apps = probe(["app-store-connect", "apps"]);
    if (!apps.ok) throw new Error("app-store-connect apps failed. Run it to see why, then retry.");
    plan.testflight = {
      bundleId,
      swiftDirectory: options.type === "monorepo-swift" ? "apps/ios" : ".",
      appExists: apps.stdout.split(/\s+/).includes(bundleId),
    };
  }
  return plan;
}

export function describePlan(plan: ActionPlan) {
  const lines: string[] = [];
  if (plan.secrets.length)
    lines.push(
      `env-manager: store prod from global defaults and push ${plan.secrets.join(", ")} to ${plan.repository}'s secrets`,
    );
  if (plan.npm)
    lines.push(
      `npm: package directory ${plan.npm.directory}`,
      plan.npm.exists
        ? `npm: ${plan.npm.name} exists; trust ${plan.repository}'s release.yml`
        : `npm: publish ${plan.npm.name}@0.0.0 as a placeholder, trust ${plan.repository}'s release.yml, disallow tokens; CI then publishes 0.1.0`,
    );
  if (plan.cloudflare)
    lines.push(
      `Cloudflare: CI deploys Worker ${plan.cloudflare.worker} to https://${plan.cloudflare.domain}`,
    );
  if (plan.testflight)
    lines.push(
      `TestFlight: register ${plan.testflight.bundleId}, ${plan.testflight.appExists ? "app record exists" : "wait for you to create the app record"}, create the internal "me" group`,
    );
  return lines;
}

/** The `.env` lines the actions add: the sync selection for the header and a section no target receives. */
export function envAdditions(plan: ActionPlan | undefined, monorepo: boolean) {
  const sections = (plan?.actions ?? []).flatMap((action) => {
    const secrets = repositorySecrets[action];
    return secrets
      ? [`# ${secrets.comment}`, ...secrets.names.map((n) => `${n}= # {optional string}`)]
      : [];
  });
  if (!sections.length) return { header: "", body: "" };
  return {
    header: `# env-manager sync.github: ${plan!.secrets.join(",")}`,
    body: (monorepo ? "# env-manager targets: none\n" : "") + sections.join("\n"),
  };
}

const assetFilePath = (file: string) => path.join(import.meta.dir, "files", "github-actions", file);
const template = (file: string) => fs.readFileSync(assetFilePath(file), "utf8");
const indent = (content: string, spaces: number) =>
  content
    .split("\n")
    .map((line) => (line ? " ".repeat(spaces) + line : line))
    .join("\n");

function appendFile(file: string, content: string) {
  disk.writeFile(file, fs.readFileSync(disk.getAbsolutePath(file), "utf8") + content);
}

/** The build settings an App Store upload needs, for the pbxproj's __TESTFLIGHT_BUILD_SETTINGS__. */
export function testflightBuildSettings(plan: ActionPlan | undefined) {
  return plan?.testflight
    ? "ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon; INFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO;"
    : "";
}

export function scaffoldGithubActions(plan: ActionPlan, options: { workflowEnv?: string }) {
  const branch = JSON.stringify(plan.branch);
  const swiftDirectory = plan.testflight?.swiftDirectory ?? ".";
  const swiftPrefix = swiftDirectory === "." ? "" : `${swiftDirectory}/`;
  const fill = (content: string) =>
    content
      .replaceAll("__BRANCH__", branch)
      .replaceAll("__BRANCH_NAME__", plan.branch)
      .replaceAll("__PACKAGE__", plan.npm?.name ?? "")
      .replaceAll("__PACKAGE_DIR__", plan.npm?.directory ?? ".")
      .replaceAll("__DOMAIN__", plan.cloudflare?.domain ?? "")
      .replaceAll("__BUNDLE_ID__", plan.testflight?.bundleId ?? "")
      .replaceAll("__SWIFT_PREFIX__", swiftPrefix)
      .replaceAll("__APP_NAME__", plan.displayName);
  const ci = ".github/workflows/ci.yml";
  const svelteLibrary = plan.type === "svelte-library";
  const docs = (folder: string, prefix = "") => {
    appendFile(".github/CI.md", "\n" + fill(template(`${folder}/${prefix}CI.md`)));
    appendFile("AGENTS.md", "\n" + fill(template(`${folder}/${prefix}AGENTS.md`)));
  };

  if (plan.npm) {
    const { directory, name } = plan.npm;
    const workspace = directory !== ".";
    disk.createDir(".github/scripts");
    disk.createDir(".changeset");
    disk.writeFile(".github/workflows/release.yml", fill(template("npm-publish/release.yml")));
    for (const file of ["release.ts", "check-package.ts"])
      disk.writeFile(`.github/scripts/${file}`, fill(template(`npm-publish/${file}`)));
    disk.writeFile(".changeset/config.json", fill(template("npm-publish/changeset-config.json")));
    // CI publishes this through trusted publishing on the first push, which also proves the trust works.
    disk.writeFile(
      ".changeset/initial-release.md",
      `---\n${JSON.stringify(plan.npm.name)}: minor\n---\n\nFirst release.\n`,
    );
    if (workspace) {
      disk.createDir(`${directory}/src`);
      disk.writeFile(`${directory}/README.md`, `# ${name}\n`);
    }
    disk.writeFile(
      `${directory}/LICENSE`,
      textBlock`
        MIT License

        Copyright (c) ${new Date().getFullYear()} ${licenseHolder}

        Permission is hereby granted, free of charge, to any person obtaining a copy
        of this software and associated documentation files (the "Software"), to deal
        in the Software without restriction, including without limitation the rights
        to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
        copies of the Software, and to permit persons to whom the Software is
        furnished to do so, subject to the following conditions:

        The above copyright notice and this permission notice shall be included in all
        copies or substantial portions of the Software.

        THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
        IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
        FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
        AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
        LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
        OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
        SOFTWARE.
      ` + "\n",
    );
    if (!svelteLibrary)
      disk.writeFile(
        `${directory}/src/index.ts`,
        `export function greet(name: string): string {\n  return \`Hello, \${name}!\`;\n}\n`,
      );
    const manifest = {
      name,
      version: "0.0.0",
      description: "",
      license: "MIT",
      repository: {
        type: "git",
        url: `git+https://github.com/${plan.repository}.git`,
        ...(workspace && { directory }),
      },
      homepage: `https://github.com/${plan.repository}#readme`,
      files: ["src", "!src/**/*.test.ts"],
      type: "module",
      exports: { ".": "./src/index.ts", "./package.json": "./package.json" },
      publishConfig: { access: "public" },
    };
    if (svelteLibrary)
      disk.updateJsonFile(`${directory}/package.json`, (data) => ({ ...manifest, ...data }));
    else if (workspace) disk.writeJsonFile(`${directory}/package.json`, manifest);
    else
      disk.updateJsonFile("package.json", ({ private: _private, name: _name, ...data }) => ({
        ...manifest,
        ...data,
      }));
    disk.updateJsonFile("package.json", (data) => ({
      ...data,
      scripts: { ...data.scripts, package: "bun .github/scripts/check-package.ts" },
    }));
    const workflow = fs.readFileSync(disk.getAbsolutePath(ci), "utf8");
    disk.writeFile(
      ci,
      workflow.replace(
        'task: ["lint:ci", typecheck, test, build]',
        'task: ["lint:ci", typecheck, test, build, package]',
      ) +
        "\n" +
        indent(template("npm-publish/changeset.yml"), 2),
    );
    docs("npm-publish");
  }

  if (plan.cloudflare) {
    if (!svelteLibrary)
      disk.copyFile({
        from: assetFilePath("cloudflare-deploy/worker.ts"),
        to: "apps/server/src/worker.ts",
      });
    const compatibilityDate = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    disk.writeFile(
      "wrangler.jsonc",
      template(
        svelteLibrary ? "cloudflare-deploy/static.jsonc" : "cloudflare-deploy/wrangler.jsonc",
      )
        .replaceAll("__WORKER_NAME__", plan.cloudflare.worker)
        .replaceAll("__COMPATIBILITY_DATE__", compatibilityDate)
        .replaceAll("__DOMAIN__", plan.cloudflare.domain),
    );
    appendFile(".gitignore", "\n# Cloudflare\n.wrangler\n");
    disk.updateJsonFile(".oxlintrc.json", (data) => ({
      ...data,
      ignorePatterns: [...data.ignorePatterns, ".wrangler"],
    }));
    disk.updateJsonFile("package.json", (data) => ({
      ...data,
      scripts: {
        ...data.scripts,
        deploy:
          "bun run web:build && env-manager run --env prod --only CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID -- bunx wrangler deploy",
        "secrets:github": "env-manager sync github prod",
      },
    }));
    const needs = plan.type === "monorepo-swift" ? ["bun", "swift"] : ["bun"];
    appendFile(
      ci,
      "\n" +
        indent(
          template("cloudflare-deploy/deploy.yml")
            .replaceAll("__NEEDS__", needs.join(", "))
            .replaceAll(
              "__NEEDS_SUCCEEDED__",
              needs.map((job) => `needs.${job}.result == 'success'`).join(" && "),
            ),
          2,
        ),
    );
    docs("cloudflare-deploy", svelteLibrary ? "static-" : "");
  }

  if (plan.testflight) {
    const directory = swiftDirectory;
    const prefix = swiftPrefix;
    disk.createDir(`${prefix}scripts`);
    disk.writeFile(
      `${prefix}scripts/archive`,
      fill(template("testflight/archive")).replaceAll("__TEAM_ID__", appleTeamId),
    );
    fs.chmodSync(disk.getAbsolutePath(`${prefix}scripts/archive`), 0o755);
    disk.copyDir({
      from: assetFilePath("testflight/Assets.xcassets"),
      to: `${prefix}Sources/App/Assets.xcassets`,
    });
    const paths = prefix
      ? [`${prefix}**`, ".github/workflows/testflight.yml"]
      : [
          "Sources/**",
          "App.xcodeproj/**",
          "Package.swift",
          "scripts/archive",
          ".github/workflows/testflight.yml",
        ];
    const pattern = prefix
      ? `^(${prefix.replaceAll("-", "\\-")}|\\.github/workflows/testflight\\.yml$)`
      : "^(Sources/|App\\.xcodeproj/|Package\\.swift$|scripts/archive$|\\.github/workflows/testflight\\.yml$)";
    disk.writeFile(
      ".github/workflows/testflight.yml",
      fill(template("testflight/testflight.yml"))
        .replaceAll("      - __PATHS__", paths.map((p) => `      - ${p}`).join("\n"))
        .replaceAll("__PATHS_PATTERN__", pattern)
        .replaceAll("__SWIFT_DIRECTORY__", directory)
        .replaceAll("# __ENV__\n", options.workflowEnv ? options.workflowEnv + "\n\n" : ""),
    );
    docs("testflight");
  }
}

function waitFor(check: () => boolean, seconds: number) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (check()) return true;
    Bun.sleepSync(5000);
  }
  return check();
}

/**
 * Creates the npm package and trusts the release workflow, before the GitHub repository exists, so a 2FA prompt that
 * nobody approves stops the run before it leaves a repository behind. npm only checks the repository name.
 */
export function prepareNpm(plan: ActionPlan) {
  if (!plan.npm) return;
  const { name } = plan.npm;
  // npm asks for 2FA in the browser only on a terminal; without one it fails with EOTP. A pseudo-terminal lets an
  // agent's run print the approval link and wait for it like a person's run does.
  const npm = (args: string) =>
    cmd(process.stdin.isTTY ? `npm ${args}` : `script -q /dev/null npm ${args}`, {
      stdio: process.stdin.isTTY ? "inherit" : ["ignore", "inherit", "inherit"],
    });
  if (!probe(["npm", "whoami"]).ok) npm("login");
  if (!plan.npm.exists) {
    // Trusted publishing can only be configured for a package that exists, so a placeholder creates it.
    npm(`publish --access public ${shellQuote("./" + plan.npm.directory)}`);
    if (!waitFor(() => probe(["npm", "view", `${name}@0.0.0`, "version"]).ok, 300))
      throw new Error(
        `npm never listed ${name}@0.0.0. Check https://www.npmjs.com/package/${name}, then rerun the npm steps by hand.`,
      );
    npm(
      `deprecate ${shellQuote(`${name}@0.0.0`)} ${shellQuote("Placeholder that created the package; install a later version.")}`,
    );
  }
  if (!probe(["npm", "trust", "list", name]).stdout.includes(plan.repository))
    npm(
      `trust github ${shellQuote(name)} --file release.yml --repo ${shellQuote(plan.repository)} --allow-publish --yes`,
    );
  npm(`access set mfa=publish ${shellQuote(name)}`);
}

/**
 * Runs after the GitHub repository exists and before the first push, so the first CI run already has its secrets.
 * Returns the steps left for a person.
 */
export function connectGithubActions(
  plan: ActionPlan,
  options: { interactive: boolean },
): string[] {
  const manual: string[] = [];

  if (plan.secrets.length) {
    cmd("env-manager init --yes");
    cmd("env-manager up");
    const info = JSON.parse(probe(["env-manager", "info"]).stdout || "{}") as {
      environments?: string[];
    };
    if (!info.environments?.includes("prod")) {
      const hasAppEnv = fs
        .readFileSync(disk.getAbsolutePath(".env"), "utf8")
        .includes("\nAPP_ENV=");
      cmd(`env-manager env create prod${hasAppEnv ? " --set APP_ENV=production" : ""}`);
    }
    cmd("env-manager sync github prod");
  }

  if (plan.testflight) {
    const { bundleId } = plan.testflight;
    const wait = options.interactive ? 20 : 0;
    const ready = Bun.spawnSync(
      [
        "app-store-connect",
        "testflight-setup",
        bundleId,
        "--name",
        plan.displayName,
        "--wait",
        String(wait),
      ],
      { stdio: ["inherit", "inherit", "inherit"] },
    );
    if (ready.exitCode === 2)
      manual.push(
        `Create the App Store Connect app for ${bundleId} at https://appstoreconnect.apple.com/apps (+ > New App, iOS, Bundle ID ${bundleId}, SKU ${bundleId}), then run \`app-store-connect testflight-setup ${bundleId} --name ${shellQuote(plan.displayName)}\` and \`gh workflow run testflight.yml\`.`,
      );
    else if (ready.exitCode !== 0)
      throw new Error("app-store-connect testflight-setup failed; see its output above.");
  }
  return manual;
}

export function describeAfterPush(plan: ActionPlan) {
  const lines: string[] = [];
  if (plan.npm)
    lines.push(
      `npm: CI publishes ${plan.npm.name}@0.1.0 once it passes; watch with \`gh run watch\`.`,
    );
  if (plan.cloudflare)
    lines.push(`Cloudflare: CI deploys to https://${plan.cloudflare.domain} once it passes.`);
  if (plan.testflight?.appExists)
    lines.push(
      `TestFlight: the push uploads a build after a ten-minute debounce; \`app-store-connect builds ${plan.testflight.bundleId}\` shows it.`,
    );
  return lines;
}
