import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";

export const WHOOP_WEB_CLIENT_ID = "37365lrcda1js3fapqfe2n40eh";

const ACCESS_COOKIE = "whoop-auth-token";
const REFRESH_COOKIE = "whoop-auth-refresh-token";
const LOGIN_URL = "https://app.whoop.com/";
const LOOKS_JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/;

export interface JwtClaims {
  exp?: number;
  client_id?: string;
  "custom:user_id"?: string | number;
}

export function decodeJwtClaims(jwt: string): JwtClaims {
  const part = jwt.split(".")[1];
  if (!part) return {};
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as JwtClaims) : {};
  } catch {
    return {};
  }
}

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
}

export interface CapturedBrowserTokens {
  accessToken: string;
  refreshToken: string;
  clientId: string;
}

function decodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isWhoopDomain(domain: string): boolean {
  const normalized = domain.replace(/^\./, "").toLowerCase();
  return normalized === "whoop.com" || normalized.endsWith(".whoop.com");
}

/**
 * Extracts WHOOP's access JWT (`whoop-auth-token`) and refresh token (`whoop-auth-refresh-token`) from a browser
 * cookie jar, returning null until both are present.
 */
export function pickWhoopCookies(cookies: readonly CdpCookie[]): CapturedBrowserTokens | null {
  const jar = cookies
    .filter((cookie) => isWhoopDomain(cookie.domain))
    .map((cookie) => ({ ...cookie, value: decodeCookieValue(cookie.value) }));
  const newestJwt = (candidates: typeof jar) =>
    candidates
      .filter((cookie) => LOOKS_JWT.test(cookie.value))
      .toSorted(
        (a, b) => (decodeJwtClaims(b.value).exp ?? 0) - (decodeJwtClaims(a.value).exp ?? 0),
      )[0];
  const access =
    newestJwt(jar.filter((cookie) => cookie.name === ACCESS_COOKIE)) ??
    newestJwt(
      jar.filter(
        (cookie) => /(auth-token|access)/i.test(cookie.name) && !/refresh/i.test(cookie.name),
      ),
    );
  const refresh =
    jar.find((cookie) => cookie.name === REFRESH_COOKIE && cookie.value.length >= 20) ??
    jar.find((cookie) => /refresh/i.test(cookie.name) && cookie.value.length > 40);
  if (!access || !refresh) return null;
  return {
    accessToken: access.value,
    refreshToken: refresh.value,
    clientId: decodeJwtClaims(access.value).client_id ?? WHOOP_WEB_CLIENT_ID,
  };
}

function findChromeBinary(): { name: string; path: string } {
  const candidates: [string, string][] = [
    ["Google Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
    ["Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
    ["Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
    ["Microsoft Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
  ];
  for (const [name, binaryPath] of candidates) {
    if (existsSync(binaryPath)) return { name, path: binaryPath };
  }
  throw new Error(
    "No Chromium browser found in /Applications (Chrome, Chromium, Brave, or Edge). Pass `whoop-pull --app-refresh-token <cookie>` instead.",
  );
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolvePort(port) : rejectPort(new Error("No free port."))));
    });
  });
}

interface CdpClient {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): void;
}

function connectCdp(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: Timer }
    >();
    const failAll = (error: Error) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
    };
    ws.onmessage = (event) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id === undefined) return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
      else entry.resolve(msg.result);
    };
    ws.onclose = () => failAll(new Error("Browser debugging connection closed."));
    ws.onerror = () => rejectConn(new Error("Could not connect to browser debugging endpoint."));
    ws.onopen = () => {
      resolveConn({
        send: <T>(method: string, params: Record<string, unknown> = {}) =>
          new Promise<T>((resolveSend, rejectSend) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rejectSend(new Error(`CDP ${method} timed out.`));
            }, timeoutMs);
            pending.set(id, {
              resolve: resolveSend as (value: unknown) => void,
              reject: rejectSend,
              timer,
            });
            ws.send(JSON.stringify({ id, method, params }));
          }),
        close: () => {
          try {
            ws.close();
          } catch {
            // Already closed.
          }
        },
      });
    };
  });
}

async function tryAutoFillSignInForm(port: number, credentials: string): Promise<boolean> {
  const sep = credentials.indexOf(":");
  if (sep <= 0) return false;
  const email = credentials.slice(0, sep);
  const password = credentials.slice(sep + 1);
  if (!email || !password) return false;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!res.ok) return false;
    const targets = (await res.json()) as {
      type?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }[];
    const page = targets.find(
      (target) =>
        target.type === "page" &&
        typeof target.url === "string" &&
        target.url.includes("id.whoop.com") &&
        typeof target.webSocketDebuggerUrl === "string",
    );
    if (!page?.webSocketDebuggerUrl) return false;

    const pageCdp = await connectCdp(page.webSocketDebuggerUrl, 5_000);
    try {
      const check = await pageCdp.send<{
        result?: { value?: { ready: boolean; challenge: boolean } };
      }>("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const emailEl = document.querySelector("input[name=email]");
          const passEl = document.querySelector("input[name=password]");
          const submitEl = document.querySelector("button[type=submit]");
          const hasChallenge = [...document.querySelectorAll("iframe")].some((f) =>
            /turnstile|captcha|challenge/i.test((f.src || "") + " " + (f.title || "")),
          );
          return {
            ready: Boolean(emailEl && passEl && submitEl && !emailEl.value),
            challenge: hasChallenge,
          };
        })()`,
      });
      if (!check.result?.value?.ready || check.result.value.challenge) return false;
      await pageCdp.send("Runtime.evaluate", {
        expression: `document.querySelector("input[name=email]")?.focus()`,
      });
      await pageCdp.send("Input.insertText", { text: email });
      await pageCdp.send("Runtime.evaluate", {
        expression: `document.querySelector("input[name=password]")?.focus()`,
      });
      await pageCdp.send("Input.insertText", { text: password });
      await Bun.sleep(250);
      await pageCdp.send("Runtime.evaluate", {
        expression: `document.querySelector("button[type=submit]")?.click()`,
      });
      return true;
    } finally {
      pageCdp.close();
    }
  } catch {
    return false;
  }
}

/**
 * Opens a fresh temporary Chrome window on app.whoop.com (never touching the user's personal profile), optionally
 * pre-fills `WHOOP_CREDENTIALS` on the plain sign-in form, waits for sign-in / SMS verification, captures
 * `whoop-auth-token` and `whoop-auth-refresh-token` over CDP `Storage.getCookies`, closes the window, deletes the
 * temp profile, and returns the captured tokens so the caller can push them to Cloudflare.
 */
export async function loginWhoopAppInIsolatedBrowser(options?: {
  timeoutMs?: number;
  dryRun?: boolean;
  credentials?: string;
}): Promise<CapturedBrowserTokens> {
  const browser = findChromeBinary();
  if (options?.dryRun) {
    return { accessToken: "", refreshToken: "", clientId: WHOOP_WEB_CLIENT_ID };
  }
  const timeoutMs = options?.timeoutMs ?? 10 * 60_000;
  const port = await freeLoopbackPort();
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "whoop-app-login-"));

  console.error(
    `Opening an isolated ${browser.name} window at ${LOGIN_URL} (your personal browser profile is untouched).`,
  );
  console.error(
    options?.credentials
      ? "Auto-filling WHOOP_CREDENTIALS once the sign-in page loads; complete any SMS verification code and the window will close automatically."
      : "Sign in to WHOOP (including any human check / SMS code); this window will close automatically once the session is captured.",
  );

  // Explicit loopback debugging port (not =0 or --remote-debugging-pipe) keeps navigator.webdriver false.
  const child: ChildProcess = spawn(
    browser.path,
    [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-default-apps",
      "--new-window",
      LOGIN_URL,
    ],
    { stdio: "ignore" },
  );

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  let cdp: CdpClient | undefined;
  const cleanup = () => {
    cdp?.close();
    if (!exited && child.pid) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  };
  const onSignal = () => {
    cleanup();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    let wsPath: string | null = null;
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      if (exited) {
        throw new Error(`${browser.name} closed before opening its debugging endpoint.`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) {
          const info = (await res.json()) as { webSocketDebuggerUrl?: string };
          if (info.webSocketDebuggerUrl) {
            const parsed = new URL(info.webSocketDebuggerUrl);
            if (/^\/devtools\/browser\/[\w-]+$/.test(parsed.pathname)) {
              wsPath = parsed.pathname;
              break;
            }
          }
        }
      } catch {
        // Still starting up.
      }
      await Bun.sleep(250);
    }
    if (!wsPath) {
      throw new Error(
        `${browser.name} did not open its local debugging port on 127.0.0.1:${port}.`,
      );
    }

    cdp = await connectCdp(`ws://127.0.0.1:${port}${wsPath}`);
    let submittedCredentials = false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (exited) {
        throw new Error("The login browser window was closed before WHOOP login finished.");
      }
      if (options?.credentials && !submittedCredentials) {
        submittedCredentials = await tryAutoFillSignInForm(port, options.credentials);
        if (submittedCredentials) {
          console.error(
            "Submitted WHOOP email/password; enter the SMS verification code in the Chrome window to finish.",
          );
        }
      }
      let cookies: CdpCookie[] = [];
      try {
        cookies = (await cdp.send<{ cookies?: CdpCookie[] }>("Storage.getCookies")).cookies ?? [];
      } catch {
        if (exited) continue;
      }
      const captured = pickWhoopCookies(cookies);
      if (captured) {
        try {
          await cdp.send("Browser.close");
        } catch {
          // Cleanup kills child if still alive.
        }
        for (let i = 0; i < 20 && !exited; i += 1) await Bun.sleep(150);
        return captured;
      }
      await Bun.sleep(500);
    }
    throw new Error(
      `Timed out after ${Math.round(timeoutMs / 60_000)} minutes waiting for WHOOP login cookies.`,
    );
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanup();
  }
}
