import { $ } from "bun";

const directory = "__PACKAGE_DIR__";
const { exports, svelte } = await Bun.file(`${directory}/package.json`).json();
// npm can mix prepack's stdout into its JSON report. Build first and inspect that exact output.
if (svelte) await $`bun run build`.cwd(directory);
// npm 12 keys the result by package name, and earlier versions return an array.
const [{ files }] = Object.values(
  await $`npm pack --ignore-scripts --dry-run --json`.cwd(directory).quiet().json(),
) as [{ files: { path: string }[] }];
const paths = files.map((file) => file.path);
const targets = (entry: string | Record<string, string>): string[] =>
  typeof entry === "string" ? [entry] : Object.values(entry).flatMap(targets);
const entries = targets(exports)
  .map((path) => path.replace(/^\.\//, ""))
  .filter((path) => path !== "package.json" && !paths.includes(path));
const output = svelte ? /^dist\/.+\.(?:js|svelte|d\.ts)$/ : /^src\/.+\.ts$/;
const unexpected = paths.filter(
  (path) =>
    !["LICENSE", "README.md", "CHANGELOG.md", "package.json"].includes(path) && !output.test(path),
);
const tests = paths.filter((path) => /\.test\./.test(path));

if (unexpected.length || tests.length || entries.length) {
  if (entries.length) console.error(`The package lacks its entry points: ${entries.join(", ")}`);
  console.error(
    "The package must contain only the library without tests, its manifest, docs and license. It holds:",
  );
  for (const path of paths.toSorted()) console.error(`  ${path}`);
  process.exit(1);
}
console.log(
  `The package holds ${paths.length} files including its entry points, manifest, docs and license.`,
);
