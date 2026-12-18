import { $ } from "bun";
import { env } from "node:process";

const tested = env.TESTED_SHA;
const branch = env.RELEASE_BRANCH;
if (!tested || !branch) throw new Error("Missing TESTED_SHA or RELEASE_BRANCH");

const [head] = (await $`git ls-remote origin ${`refs/heads/${branch}`}`.text()).split("\t");
if (head !== tested) {
  console.log(
    `${branch} is at ${head}, past the commit CI tested (${tested}). A later CI run releases what is pending.`,
  );
  process.exit(0);
}

const directory = "__PACKAGE_DIR__";
const manifest = `${directory}/package.json`;
const pending = (await $`git ls-files .changeset`.text())
  .split("\n")
  .filter((path) => /^\.changeset\/.+\.md$/.test(path));
if (pending.length) {
  await $`bunx changeset version`;
  // Bun records the workspace version in its lockfile.
  await $`bun install --lockfile-only --ignore-scripts`;
}

const { name, version } = await Bun.file(manifest).json();
// npm answers an unknown version with nothing, and a package it has never seen with E404.
const published =
  (await $`npm view ${`${name}@${version}`} version`.nothrow().quiet().text()).trim() === version;
// Publishing before pushing lets a rerun converge: a version npm already has is skipped, and its commit is pushed.
if (published) console.log(`${name}@${version} is already on npm.`);
else {
  const publish = await $`npm publish`.cwd(directory).nothrow();
  // npm holds a new version back for a few minutes, during which `npm view` cannot see it. A run in that window
  // publishes it again and npm answers 409, which means the version is there.
  if (publish.exitCode !== 0 && !/cannot publish over/i.test(publish.stderr.toString()))
    process.exit(publish.exitCode);
}

if (pending.length) {
  await $`git add --all .changeset ${manifest} bun.lock`;
  const changelog = `${directory}/CHANGELOG.md`;
  if (await Bun.file(changelog).exists()) await $`git add ${changelog}`;
  await $`git -c user.name=${"github-actions[bot]"} -c user.email=${"41898282+github-actions[bot]@users.noreply.github.com"} commit -m ${`chore(release): ${name}@${version}`}`;
  await $`git push origin ${`HEAD:${branch}`}`;
}
