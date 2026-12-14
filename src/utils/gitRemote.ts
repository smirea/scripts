export type RepoKey = string & { readonly __brand: "RepoKey" };

/** Normalizes a remote so ssh/https spellings and `github.com-<alias>` ssh hosts of one repo compare equal. */
export function parseRemote(url: string): { key: RepoKey; cloneUrl: string } | undefined {
  const match = url
    .trim()
    .match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i);
  if (!match) return undefined;
  const host = match[1]!.toLowerCase().replace(/^github\.com-.+$/, "github.com");
  const repoPath = match[2]!;
  return {
    key: `${host}/${repoPath.toLowerCase()}` as RepoKey,
    cloneUrl: host === "github.com" ? `git@github.com:${repoPath}.git` : url.trim(),
  };
}
