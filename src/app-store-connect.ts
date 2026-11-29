#!/usr/bin/env bun
import { createScript } from "./utils/createScript";

import { createSign } from "node:crypto";

import env from "./env";

const API = "https://api.appstoreconnect.apple.com";
const NEW_APP_URL = "https://appstoreconnect.apple.com/apps";

interface Resource<A = Record<string, unknown>> {
  id: string;
  type: string;
  attributes: A;
}

interface App {
  name: string;
  bundleId: string;
}

interface BetaGroup {
  name: string;
  isInternalGroup: boolean;
  hasAccessToAllBuilds?: boolean;
}

interface Build {
  version: string;
  uploadedDate: string;
  processingState: string;
}

function credentials() {
  const missing = (["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY_B64"] as const).filter(
    (name) => !env[name],
  );
  if (missing.length)
    throw new Error(
      `Missing ${missing.join(", ")} in ~/code/scripts. Run \`env-manager init --yes\` there to copy the App Store Connect key from env-manager's global defaults.`,
    );
  return {
    keyId: env.ASC_KEY_ID!,
    issuerId: env.ASC_ISSUER_ID!,
    privateKey: Buffer.from(env.ASC_PRIVATE_KEY_B64!, "base64").toString("utf8"),
  };
}

let token: { value: string; expires: number } | undefined;

function bearer() {
  const now = Math.floor(Date.now() / 1000);
  if (token && token.expires - 60 > now) return token.value;
  const { keyId, issuerId, privateKey } = credentials();
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg: "ES256", kid: keyId, typ: "JWT" });
  // Apple rejects tokens that live longer than 20 minutes.
  const expires = now + 1200;
  const body = encode({ iss: issuerId, iat: now, exp: expires, aud: "appstoreconnect-v1" });
  const signature = createSign("SHA256")
    .update(`${head}.${body}`)
    .sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  token = { value: `${head}.${body}.${signature}`, expires };
  return token.value;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer()}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`App Store Connect ${method} ${path}: ${response.status} ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}

const list = async <A>(path: string) => (await request<{ data: Resource<A>[] }>("GET", path)).data;

export async function findApp(bundleId: string) {
  const apps = await list<App>(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}`);
  return apps.find((app) => app.attributes.bundleId === bundleId);
}

async function findBundleId(identifier: string) {
  const ids = await list<{ identifier: string }>(
    `/v1/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&fields[bundleIds]=identifier`,
  );
  return ids.find((id) => id.attributes.identifier === identifier);
}

interface Tester {
  email: string;
  firstName?: string;
  lastName?: string;
}

const testersOf = (groupId: string) =>
  list<Tester>(
    `/v1/betaGroups/${groupId}/betaTesters?fields[betaTesters]=email,firstName,lastName&limit=200`,
  );

// Tester ids are per app, so the same person is matched across apps by email.
async function testersOfGroupsNamed(name: string, except: string) {
  const groups = await list<BetaGroup>(
    `/v1/betaGroups?filter[name]=${encodeURIComponent(name)}&filter[isInternalGroup]=true&limit=200`,
  );
  const testers = new Map<string, Tester>();
  for (const group of groups) {
    if (group.id === except || group.attributes.name !== name) continue;
    for (const tester of await testersOf(group.id))
      testers.set(tester.attributes.email, tester.attributes);
  }
  return [...testers.values()];
}

function printNewAppSteps(bundleId: string, name: string) {
  console.log(
    [
      "",
      `App Store Connect has no app for ${bundleId}, and Apple's API cannot create one. Create it by hand:`,
      `  1. Open ${NEW_APP_URL} and choose + > New App.`,
      `  2. Platform iOS, Name "${name}", Primary Language English (U.S.), Bundle ID ${bundleId}, SKU ${bundleId}, User Access Full Access.`,
      "",
    ].join("\n"),
  );
}

interface TestflightSetupOptions {
  bundleId: string;
  name: string;
  group: string;
  waitMinutes: number;
  dryRun: boolean;
}

/**
 * Everything TestFlight needs before the first upload that the API can do: the bundle id, then, once the app record
 * exists, an internal group with access to every build and the same testers as the other apps' group of that name.
 * Returns whether the app record exists, because only a person can create it.
 */
export async function setupTestflight(options: TestflightSetupOptions): Promise<boolean> {
  const { bundleId, name, group, dryRun } = options;
  if (await findBundleId(bundleId)) console.log(`Bundle id ${bundleId} is registered.`);
  else if (dryRun) console.log(`[dry-run] Would register bundle id ${bundleId}.`);
  else {
    await request("POST", "/v1/bundleIds", {
      data: {
        type: "bundleIds",
        // Apple allows only letters, numbers and spaces in the name.
        attributes: {
          identifier: bundleId,
          name: name.replace(/[^a-zA-Z0-9 ]/g, " ").trim(),
          platform: "IOS",
        },
      },
    });
    console.log(`Registered bundle id ${bundleId}.`);
  }

  let app = await findApp(bundleId);
  if (!app) {
    printNewAppSteps(bundleId, name);
    if (dryRun || options.waitMinutes <= 0) return false;
    console.log(`Waiting up to ${options.waitMinutes} minutes for the app to appear…`);
    const deadline = Date.now() + options.waitMinutes * 60_000;
    while (!app && Date.now() < deadline) {
      await Bun.sleep(10_000);
      app = await findApp(bundleId);
    }
    if (!app) {
      console.log(
        `The app still doesn't exist. After creating it, run: app-store-connect testflight-setup ${bundleId} --name ${JSON.stringify(name)}`,
      );
      return false;
    }
  }
  console.log(`App "${app.attributes.name}" exists (${app.id}).`);

  const groups = await list<BetaGroup>(`/v1/apps/${app.id}/betaGroups`);
  let existing = groups.find((g) => g.attributes.name === group && g.attributes.isInternalGroup);
  if (!existing) {
    if (dryRun) {
      console.log(`[dry-run] Would create internal group "${group}" with access to every build.`);
      return true;
    }
    existing = (
      await request<{ data: Resource<BetaGroup> }>("POST", "/v1/betaGroups", {
        data: {
          type: "betaGroups",
          attributes: { name: group, isInternalGroup: true, hasAccessToAllBuilds: true },
          relationships: { app: { data: { type: "apps", id: app.id } } },
        },
      })
    ).data;
    console.log(`Created internal group "${group}" with access to every build.`);
  }

  const current = new Set((await testersOf(existing.id)).map((t) => t.attributes.email));
  const wanted = (await testersOfGroupsNamed(group, existing.id)).filter(
    (t) => !current.has(t.email),
  );
  if (!wanted.length) console.log(`Group "${group}" has its testers.`);
  else if (dryRun) console.log(`[dry-run] Would add ${wanted.length} tester(s) to "${group}".`);
  else {
    for (const tester of wanted)
      await request("POST", "/v1/betaTesters", {
        data: {
          type: "betaTesters",
          attributes: tester,
          relationships: { betaGroups: { data: [{ type: "betaGroups", id: existing.id }] } },
        },
      });
    console.log(`Added ${wanted.length} tester(s) from your other apps' "${group}" groups.`);
  }
  return true;
}

if (import.meta.main) {
  await createScript("app-store-connect")
    .usage("$0 <command> [options]")
    .command(
      "apps",
      "List the apps in App Store Connect.",
      (command) => command,
      async () => {
        const apps = await list<App>("/v1/apps?fields[apps]=name,bundleId&limit=200");
        console.table(apps.map((app) => ({ id: app.id, ...app.attributes })));
      },
    )
    .command(
      "builds <bundle-id>",
      "List an app's most recent builds and their processing state.",
      (command) =>
        command
          .positional("bundle-id", {
            type: "string",
            demandOption: true,
            describe: "e.g. com.stefan.my-app",
          })
          .option("limit", {
            type: "number",
            default: 5,
            describe: "Number of builds, newest first.",
          }),
      async (argv) => {
        const app = await findApp(argv.bundleId);
        if (!app)
          throw new Error(`No app for ${argv.bundleId}. \`app-store-connect apps\` lists them.`);
        const builds = await list<Build>(
          `/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&limit=${argv.limit}&fields[builds]=version,uploadedDate,processingState`,
        );
        console.table(builds.map((build) => build.attributes));
      },
    )
    .command(
      "testflight-setup <bundle-id>",
      "Register the bundle id, wait for the app record, and create an internal TestFlight group with every build and your usual testers.",
      (command) =>
        command
          .positional("bundle-id", {
            type: "string",
            demandOption: true,
            describe: "e.g. com.stefan.my-app",
          })
          .option("name", {
            type: "string",
            demandOption: true,
            describe: "App name shown in App Store Connect.",
          })
          .option("group", {
            type: "string",
            default: "me",
            describe:
              "Internal group to create; testers come from your other apps' groups of this name.",
          })
          .option("wait", {
            type: "number",
            default: 0,
            describe: "Minutes to wait for you to create the app record, polling every 10 seconds.",
          })
          .option("dry-run", {
            type: "boolean",
            default: false,
            describe: "Read only; print what would change.",
          }),
      async (argv) => {
        const ready = await setupTestflight({
          bundleId: argv.bundleId,
          name: argv.name,
          group: argv.group,
          waitMinutes: argv.wait,
          dryRun: argv.dryRun,
        });
        if (!ready) process.exitCode = 2;
      },
    )
    .demandCommand(1, "Choose a command.")
    .recommendCommands()
    .parseAsync();
}
