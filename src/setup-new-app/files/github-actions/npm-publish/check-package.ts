import { $ } from "bun";

const directory = "__PACKAGE_DIR__";
// npm 12 keys the result by package name, and earlier versions return an array.
const [{ files }] = Object.values(
  await $`npm pack --dry-run --json`.cwd(directory).quiet().json(),
) as [{ files: { path: string }[] }];
const paths = files.map((file) => file.path);
const { exports } = await Bun.file(`${directory}/package.json`).json();
const entries = Object.values(exports as Record<string, string>)
  .map((path) => path.replace(/^\.\//, ""))
  .filter((path) => path !== "package.json" && !paths.includes(path));
const unexpected = paths.filter(
  (path) =>
    !["LICENSE", "README.md", "CHANGELOG.md", "package.json"].includes(path) &&
    !/^src\/.+\.ts$/.test(path),
);
const tests = paths.filter((path) => path.endsWith(".test.ts"));

if (unexpected.length || tests.length || entries.length) {
  if (entries.length) console.error(`The package lacks its entry points: ${entries.join(", ")}`);
  console.error(
    "The package must hold only the source without tests, the manifest, the README, the changelog and the license. It holds:",
  );
  for (const path of paths.toSorted()) console.error(`  ${path}`);
  process.exit(1);
}
console.log(
  `The package holds ${paths.length} files: the source, the manifest, the docs and the license.`,
);
