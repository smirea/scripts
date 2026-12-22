export type ScriptCommand =
  | {
      name: string;
      source: string;
      /** Short usage hint for `ai-files/GLOBAL_AGENTS.md`, or `null` if the name is self-explanatory. */
      description: string | null;
      /** Left out of `ai-files/GLOBAL_AGENTS.md` so agents aren't nudged toward a script meant only for Stefan. */
      hiddenFromAgents?: true;
    }
  | {
      name: string;
      source: string;
      aliasOf: string;
    };

export const SCRIPT_COMMANDS = [
  {
    name: "gai",
    source: "src/git-commit-ai.ts",
    description:
      "Generate a conventional commit message with Gemini or commit with AI attribution.",
    hiddenFromAgents: true,
  },
  { name: "git-ai-cim", source: "src/git-commit-ai.ts", aliasOf: "gai" },
  {
    name: "git-worktree",
    source: "src/git-worktree.ts",
    description: "manage worktrees",
  },
  { name: "wt", source: "src/git-worktree.ts", aliasOf: "git-worktree" },
  {
    name: "agent-t3-worktree",
    source: "src/agent-t3-worktree.ts",
    description: "T3 worktree setup and cleanup",
  },
  {
    name: "agent-simulator",
    source: "src/agent-simulator.ts",
    description: "per-worktree iOS simulators",
  },
  {
    name: "pr-ship",
    source: "src/pr-ship.ts",
    description: "PR checks, reviews and merge",
  },
  {
    name: "procrastimate",
    source: "src/procrastimate.ts",
    description: "tasks, comments and labels",
  },
  {
    name: "git-invite-ai-to-repos",
    source: "src/git-invite-ai-to-repos.ts",
    description: "GitHub AI account invites",
  },
  {
    name: "whoop-pull",
    source: "src/whoop.ts",
    description: "WHOOP health and workout data",
  },
  {
    name: "garmin",
    source: "src/garmin.ts",
    description: "Garmin metrics and activities",
  },
  {
    name: "macrofactor",
    source: "src/macrofactor.ts",
    description: "nutrition logs",
  },
  {
    name: "workouts",
    source: "src/workouts.ts",
    description: "MacroFactor workouts and programs",
  },
  {
    name: "voice-memo-parse",
    source: "src/voice-memo-parse.ts",
    description: "Apple Voice Memos and transcripts",
  },
  {
    name: "anylist",
    source: "src/anylist.ts",
    description: "shopping lists and favorites",
  },
  {
    name: "convex-manage",
    source: "src/convex-manage.ts",
    description: "local Convex deployments",
  },
  {
    name: "google-maps",
    source: "src/google-maps.ts",
    description: "places and reviews",
  },
  {
    name: "cookunity",
    source: "src/cookunity.ts",
    description: "meal catalogs and macros",
  },
  {
    name: "222",
    source: "src/222.ts",
    description: "social events and invites",
  },
  {
    name: "airbnb",
    source: "airbnb.ts",
    description: "stay search, quotes, reservations and wishlists",
  },
  {
    name: "bgstats",
    source: "src/bgstats.ts",
    description: "board game plays",
  },
  {
    name: "clocktracker",
    source: "src/clocktracker.ts",
    description: "Clocktower plays to BG Stats",
  },
  {
    name: "cron-bgstats-sync",
    source: "src/cron-bgstats-sync.ts",
    description: "daily ClockTracker sync",
  },
  {
    name: "email-inbox",
    source: "src/email-inbox.ts",
    description: "read saved email",
  },
  {
    name: "sms-inbox",
    source: "src/sms-inbox.ts",
    description: "read saved texts",
  },
  {
    name: "app-store-connect",
    source: "src/app-store-connect.ts",
    description: "apps, builds and TestFlight",
  },
  {
    name: "iphone-deploy",
    source: "src/iphone-deploy.ts",
    description: "iOS installs and download links",
  },
  {
    name: "x",
    source: "src/x.ts",
    description: "posts, search, timelines and bookmarks",
  },
  {
    name: "repo-sync",
    source: "src/repo-sync.ts",
    description: "sync Mac repos and T3 projects",
  },
  {
    name: "fork-sync",
    source: "src/fork-sync.ts",
    description: "rebase and reinstall forks",
  },
  {
    name: "cron",
    source: "src/cron.ts",
    description: "nightly Mac cleanup and updates",
  },
  {
    name: "setup-new-app",
    source: "src/setup-new-app/index.ts",
    description: "scaffold apps and repos",
  },
  {
    name: "airvisual",
    source: "src/airvisual.ts",
    description: "indoor air quality",
  },
  {
    name: "fancyleds",
    source: "src/fancyleds.ts",
    description: "local HDMI sync box control",
  },
  {
    name: "tv-controller",
    source: "src/tv-controller.ts",
    description: "navigate Google and Samsung TVs",
  },
] as const satisfies ScriptCommand[];

export function findScriptCommand(name: string): ScriptCommand | undefined {
  return SCRIPT_COMMANDS.find((command) => command.name === name);
}
