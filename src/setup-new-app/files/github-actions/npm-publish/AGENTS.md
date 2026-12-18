# Releases

- `__PACKAGE__` in `__PACKAGE_DIR__` publishes the library files listed in its manifest, with the README, changelog and license. `bun run package` checks the tarball for missing exports, tests and unexpected files.
- Within that package, a change to `src` (tests aside) or `package.json` adds a changeset in the same change: `.changeset/<short-name>.md`, with `'__PACKAGE__': patch`, `minor`, or `major` as its front matter and a sentence or two for the changelog, written for someone upgrading. The pull request check fails without one. A change that should not release takes `bunx changeset add --empty`.
- Before you write a `major` changeset, ask the maintainer to confirm it.
- Every push to the default branch whose CI passes runs `.github/workflows/release.yml`, which versions, publishes through npm trusted publishing and commits the version. `.github/CI.md` has the details.
