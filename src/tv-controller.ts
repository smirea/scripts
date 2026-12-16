#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import env from "./env";
import { createScript } from "./utils/createScript";
import {
  buildFingerprint,
  formatScreenText,
  matchScreenItem,
  parseAndroidUiXml,
  parseOcrScreen,
  planDirectionStep,
  scaleNormalizedBounds,
  type Bounds,
  type DirectionKey,
  type RawOcrOutput,
  type ScreenItem,
  type ScreenState,
  type TvTarget,
} from "./utils/tvScreenParser";

type ParserMode = "auto" | "a11y" | "ocr" | "gemini";
type StartFrom = "current" | "home" | "settings";

const GEMINI_VISION_MODEL = "gemini-2.5-flash";
const OCR_SWIFT_SOURCE = path.join(import.meta.dir, "utils", "tvVisionOcr.swift");
const OCR_CACHE_DIR = path.join(os.homedir(), ".cache", "tv-controller");
const OCR_BINARY_PATH = path.join(OCR_CACHE_DIR, "tv-vision-ocr");

const GTV_KEY_MAP: Record<string, string> = {
  up: "KEYCODE_DPAD_UP",
  down: "KEYCODE_DPAD_DOWN",
  left: "KEYCODE_DPAD_LEFT",
  right: "KEYCODE_DPAD_RIGHT",
  ok: "KEYCODE_DPAD_CENTER",
  center: "KEYCODE_DPAD_CENTER",
  select: "KEYCODE_DPAD_CENTER",
  enter: "KEYCODE_ENTER",
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  menu: "KEYCODE_MENU",
  settings: "KEYCODE_SETTINGS",
  volup: "KEYCODE_VOLUME_UP",
  voldown: "KEYCODE_VOLUME_DOWN",
  mute: "KEYCODE_VOLUME_MUTE",
  power: "KEYCODE_POWER",
  wake: "KEYCODE_WAKEUP",
  sleep: "KEYCODE_SLEEP",
  play: "KEYCODE_MEDIA_PLAY",
  pause: "KEYCODE_MEDIA_PAUSE",
  playpause: "KEYCODE_MEDIA_PLAY_PAUSE",
  stop: "KEYCODE_MEDIA_STOP",
  next: "KEYCODE_MEDIA_NEXT",
  prev: "KEYCODE_MEDIA_PREVIOUS",
  rewind: "KEYCODE_MEDIA_REWIND",
  ff: "KEYCODE_MEDIA_FAST_FORWARD",
  search: "KEYCODE_SEARCH",
  del: "KEYCODE_DEL",
  tab: "KEYCODE_TAB",
  escape: "KEYCODE_ESCAPE",
};

const SAMSUNG_KEY_MAP: Record<string, string> = {
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  ok: "Return",
  enter: "Return",
  select: "Return",
  center: "Return",
  back: "XF86Back",
  return: "XF86Back",
  home: "XF86Home",
  menu: "XF86Menu",
  exit: "XF86Exit",
  info: "XF86Info",
  volup: "XF86AudioRaiseVolume",
  voldown: "XF86AudioLowerVolume",
  mute: "XF86AudioMute",
  power: "XF86PowerOff",
  hdmi1: "XF86DiscretHDMI1",
  hdmi2: "XF86DiscretHDMI2",
  hdmi3: "XF86DiscretHDMI3",
  hdmi4: "XF86DiscretHDMI4",
  tv: "XF86DiscretSourceTV",
  guide: "XF86ChannelGuide",
  channels: "XF86ChannelList",
  play: "XF86AudioPlay",
  pause: "XF86AudioPause",
  stop: "XF86AudioStop",
  playpause: "XF86PlayBack",
  next: "XF86AudioNext",
  prev: "XF86AudioPrev",
  rewind: "XF86AudioRewind",
  ff: "XF86AudioForward",
  red: "XF86Red",
  green: "XF86Green",
  yellow: "XF86Yellow",
  blue: "XF86Blue",
  "0": "0",
  "1": "1",
  "2": "2",
  "3": "3",
  "4": "4",
  "5": "5",
  "6": "6",
  "7": "7",
  "8": "8",
  "9": "9",
};

const GTV_APP_ALIASES: Record<string, { type: "pkg" | "action"; value: string }> = {
  smarttube: { type: "pkg", value: "org.smarttube.stable" },
  youtube: { type: "pkg", value: "org.smarttube.stable" },
  "youtube-official": { type: "pkg", value: "com.google.android.youtube.tv" },
  projectivy: { type: "pkg", value: "com.spocky.projengmenu" },
  launcher: { type: "pkg", value: "com.spocky.projengmenu" },
  artemis: { type: "pkg", value: "com.limelight.noir" },
  wholphin: { type: "pkg", value: "com.github.damontecres.wholphin" },
  jellyfin: { type: "pkg", value: "com.github.damontecres.wholphin" },
  aerial: { type: "pkg", value: "com.neilturner.aerialviews" },
  obtainium: { type: "pkg", value: "dev.imranr.obtainium" },
  netflix: { type: "pkg", value: "com.netflix.ninja" },
  disney: { type: "pkg", value: "com.disney.disneyplus" },
  hulu: { type: "pkg", value: "com.hulu.livingroomplus" },
  appletv: { type: "pkg", value: "com.apple.atve.androidtv.appletv" },
  prime: { type: "pkg", value: "com.amazon.amazonvideo.livingroom" },
  crunchyroll: { type: "pkg", value: "com.crunchyroll.crunchyroid" },
  spotify: { type: "pkg", value: "com.spotify.tv.android" },
  steamlink: { type: "pkg", value: "com.valvesoftware.steamlink" },
  nebula: { type: "pkg", value: "tv.standard.nebula" },
  keymapper: { type: "pkg", value: "io.github.sds100.keymapper" },
  brightness: { type: "pkg", value: "com.stefan.tvbrightness" },
  settings: { type: "action", value: "android.settings.SETTINGS" },
  display: { type: "action", value: "android.settings.DISPLAY_SETTINGS" },
  sound: { type: "action", value: "android.settings.SOUND_SETTINGS" },
  network: { type: "action", value: "android.settings.WIFI_SETTINGS" },
  apps: { type: "action", value: "android.settings.MANAGE_APPLICATIONS_SETTINGS" },
  dev: { type: "action", value: "android.settings.APPLICATION_DEVELOPMENT_SETTINGS" },
  accessibility: { type: "action", value: "android.settings.ACCESSIBILITY_SETTINGS" },
  bluetooth: { type: "action", value: "android.settings.BLUETOOTH_SETTINGS" },
};

const SAMSUNG_APP_ALIASES: Record<string, string> = {
  settings: "org.tizen.menu",
  menu: "org.tizen.menu",
  vetro: "vetrotvapp.app",
  tv: "org.tizen.tv-viewer",
  sources: "com.samsung.tv.csfs",
  "connected-devices": "com.samsung.tv.csfs",
  "universal-remote": "org.tizen.mbr-app",
  mbr: "org.tizen.mbr-app",
};

const SAMSUNG_VETRO_ROUTED_KEYS = new Set([
  "XF86Home",
  "XF86PowerOff",
  "XF86AudioRaiseVolume",
  "XF86AudioLowerVolume",
  "XF86AudioMute",
  "XF86DiscretHDMI1",
  "XF86DiscretHDMI2",
  "XF86DiscretHDMI3",
  "XF86DiscretHDMI4",
  "XF86DiscretSourceTV",
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function makeTempPngPath(prefix: string): string {
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}.png`);
}

function ensureOcrBinary(): string {
  if (!existsSync(OCR_SWIFT_SOURCE)) {
    throw new Error(`Missing OCR Swift helper at ${OCR_SWIFT_SOURCE}`);
  }
  mkdirSync(OCR_CACHE_DIR, { recursive: true });
  const needsBuild =
    !existsSync(OCR_BINARY_PATH) ||
    statSync(OCR_SWIFT_SOURCE).mtimeMs > statSync(OCR_BINARY_PATH).mtimeMs;
  if (needsBuild) {
    execFileSync("swiftc", ["-O", OCR_SWIFT_SOURCE, "-o", OCR_BINARY_PATH], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
  }
  return OCR_BINARY_PATH;
}

function runLocalVisionOcr(imagePath: string): RawOcrOutput {
  const bin = ensureOcrBinary();
  const stdout = execFileSync(bin, [imagePath], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    timeout: 45_000,
  });
  return JSON.parse(stdout) as RawOcrOutput;
}

interface GeminiParsedScreen {
  title?: string | null;
  focused?: string | null;
  scrollable?: boolean;
  items?: Array<{
    label: string;
    subtitle?: string | null;
    focused?: boolean;
    checked?: boolean | null;
    bounds?: number[];
  }>;
}

async function runGeminiScreenParser(
  pngBuffer: Buffer,
  meta: { target: TvTarget; app?: string; window?: string },
): Promise<ScreenState> {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set; use --parser ocr or configure GEMINI_API_KEY.");
  }

  const prompt = [
    "You are parsing a 16:9 TV UI screenshot so an automated remote-control script can navigate it with D-pad keys.",
    "Return strictly valid JSON with this exact shape:",
    '{"title": string|null, "focused": string|null, "scrollable": boolean, "items": [{"label": string, "subtitle": string|null, "focused": boolean, "checked": boolean|null, "bounds": [x1, y1, x2, y2]}]}',
    "Rules:",
    "- List every visible selectable/interactive menu item, button, tab, tile, or setting row in reading order.",
    "- Set focused=true on the SINGLE item that currently has the visual focus highlight (white pill, bright border, enlarged/highlighted card, or cursor). Set top-level focused to that item's label.",
    "- Put any current value or secondary description on the same row into subtitle (e.g. label='Picture Mode', subtitle='Filmmaker Mode').",
    "- bounds MUST be normalized 0..1000 coordinates [x1, y1, x2, y2] where (0,0) is top-left and (1000,1000) is bottom-right.",
    "- Keep labels concise and exact as shown on screen. Ignore blurred background video behind translucent menus.",
  ].join("\n");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_VISION_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            { inline_data: { mime_type: "image/png", data: pngBuffer.toString("base64") } },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gemini vision parse failed (${res.status}): ${body.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error("Gemini vision returned empty response");
  }

  const parsed = JSON.parse(text) as GeminiParsedScreen;
  const items: ScreenItem[] = (parsed.items ?? [])
    .filter((it) => it && typeof it.label === "string" && it.label.trim().length > 0)
    .map((it, idx) => {
      const b: Bounds =
        Array.isArray(it.bounds) && it.bounds.length === 4
          ? scaleNormalizedBounds(it.bounds, 1920, 1080)
          : [0, idx * 80, 400, idx * 80 + 60];
      return {
        ref: `@e${idx + 1}`,
        label: it.label.trim(),
        subtitle: it.subtitle?.trim() || undefined,
        focused: Boolean(it.focused),
        checked: typeof it.checked === "boolean" ? it.checked : undefined,
        bounds: b,
        center: [Math.round((b[0] + b[2]) / 2), Math.round((b[1] + b[3]) / 2)],
      };
    });

  const focusedItem =
    items.find((i) => i.focused) ??
    (parsed.focused ? matchScreenItem(items, parsed.focused) : undefined);
  if (focusedItem && !focusedItem.focused) {
    focusedItem.focused = true;
  }

  return {
    target: meta.target,
    source: "gemini",
    app: meta.app,
    window: meta.window,
    title: parsed.title?.trim() || undefined,
    focused: focusedItem?.label ?? parsed.focused?.trim() ?? undefined,
    scrollable: Boolean(parsed.scrollable),
    items,
    fingerprint: buildFingerprint(focusedItem?.label ?? parsed.focused ?? undefined, items),
  };
}

async function parsePngFile(
  pngPath: string,
  parser: ParserMode,
  meta: { target: TvTarget; app?: string; window?: string },
): Promise<ScreenState> {
  if (parser === "gemini") {
    return runGeminiScreenParser(readFileSync(pngPath), meta);
  }
  const rawOcr = runLocalVisionOcr(pngPath);
  const ocrState = parseOcrScreen(rawOcr, meta);
  if (
    parser === "auto" &&
    (!ocrState.focused || ocrState.items.length === 0) &&
    env.GEMINI_API_KEY
  ) {
    return runGeminiScreenParser(readFileSync(pngPath), meta);
  }
  return ocrState;
}

class GtvClient {
  readonly serial: string;

  constructor(ip = env.GTV_IP, port = env.GTV_ADB_PORT) {
    this.serial = `${ip}:${port}`;
  }

  private ensureConnected(): void {
    const devices = execFileSync("adb", ["devices"], { encoding: "utf8", timeout: 5_000 });
    const connectedRe = new RegExp(`^${this.serial.replaceAll(".", "\\.")}\\s+device\\b`, "m");
    if (connectedRe.test(devices)) return;

    const connectOut = execFileSync("adb", ["connect", this.serial], {
      encoding: "utf8",
      timeout: 8_000,
    });
    if (!/connected to|already connected/i.test(connectOut)) {
      throw new Error(`Could not connect ADB to Google TV at ${this.serial}: ${connectOut.trim()}`);
    }
  }

  shell(command: string, timeoutMs = 10_000): string {
    this.ensureConnected();
    return execFileSync("adb", ["-s", this.serial, "shell", command], {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: timeoutMs,
    });
  }

  screencap(): Buffer {
    this.ensureConnected();
    return execFileSync("adb", ["-s", this.serial, "exec-out", "screencap", "-p"], {
      maxBuffer: 25 * 1024 * 1024,
      timeout: 12_000,
    });
  }

  getFocusInfo(): { app?: string; window?: string; awake: boolean } {
    const raw = this.shell(
      "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | head -4; dumpsys power | grep -E 'mWakefulness=|Display Power:' | head -3",
    );
    const focusMatch = /mCurrentFocus=Window\{[^}]*\s+([^\s/}]+)\/([^\s}]+)\}/.exec(raw);
    const appMatch = /mFocusedApp=ActivityRecord\{[^}]*\s+([^\s/}]+)\/([^\s}]+)/.exec(raw);
    const awake = !/mWakefulness=Asleep|mWakefulness=Dozing|state=OFF/i.test(raw);
    return {
      app: focusMatch?.[1] ?? appMatch?.[1],
      window: focusMatch
        ? `${focusMatch[1]}/${focusMatch[2]}`
        : appMatch
          ? `${appMatch[1]}/${appMatch[2]}`
          : undefined,
      awake,
    };
  }

  async status() {
    const focus = this.getFocusInfo();
    return {
      target: "gtv" as const,
      serial: this.serial,
      connected: true,
      awake: focus.awake,
      app: focus.app ?? null,
      window: focus.window ?? null,
    };
  }

  resolveKey(raw: string): string {
    const lower = raw.toLowerCase();
    if (GTV_KEY_MAP[lower]) return GTV_KEY_MAP[lower];
    const upper = raw.toUpperCase();
    if (upper.startsWith("KEYCODE_") || /^\d+$/.test(upper)) return upper;
    throw new Error(
      `Unknown Google TV key "${raw}". Known aliases: ${Object.keys(GTV_KEY_MAP).join(", ")}`,
    );
  }

  sendKey(raw: string): void {
    const keycode = this.resolveKey(raw);
    this.shell(`input keyevent ${keycode}`);
  }

  sendKeyBurst(raw: string, count: number): void {
    const keycode = this.resolveKey(raw);
    if (count <= 1) {
      this.shell(`input keyevent ${keycode}`);
      return;
    }
    // Android `input keyevent` accepts multiple keycodes in one invocation, avoiding per-key ADB overhead.
    const args = Array.from({ length: count }, () => keycode).join(" ");
    this.shell(`input keyevent ${args}`, Math.max(10_000, count * 600));
  }

  holdKey(raw: string): void {
    const keycode = this.resolveKey(raw);
    this.shell(`input keyevent --longpress ${keycode}`);
  }

  typeText(text: string, submit = false): void {
    const escaped = text
      .replace(/\\/g, "\\\\")
      .replace(/ /g, "%s")
      .replace(/(["'`$&|;<>()?*~#])/g, "\\$1");
    this.shell(`input text "${escaped}"`);
    if (submit) {
      this.shell("input keyevent KEYCODE_ENTER");
    }
  }

  openApp(app: string, opts: { fresh?: boolean } = {}): { launched: string } {
    const alias = GTV_APP_ALIASES[app.toLowerCase()];
    if (alias?.type === "action") {
      if (opts.fresh && alias.value === "android.settings.SETTINGS") {
        this.shell("am force-stop com.android.tv.settings");
      }
      this.shell(`am start -a ${alias.value}`);
      return { launched: alias.value };
    }
    if (app.startsWith("android.settings.")) {
      if (opts.fresh) {
        this.shell("am force-stop com.android.tv.settings");
      }
      this.shell(`am start -a ${app}`);
      return { launched: app };
    }
    const pkg = alias?.value ?? app;
    if (pkg.includes("/")) {
      this.shell(`am start -n ${pkg}`);
      return { launched: pkg };
    }
    const leanback = this.shell(
      `monkey -p ${pkg} -c android.intent.category.LEANBACK_LAUNCHER 1 2>&1 || true`,
    );
    if (/No activities found/i.test(leanback)) {
      this.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    }
    return { launched: pkg };
  }

  getSetting(namespace: string, key: string): string {
    return this.shell(`settings get ${namespace} ${key}`).trim();
  }

  setSetting(namespace: string, key: string, value: string): void {
    this.shell(`settings put ${namespace} ${key} ${value}`);
  }

  listSettings(namespace: string, filter?: string): string[] {
    const lines = this.shell(`settings list ${namespace}`)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!filter) return lines;
    const q = filter.toLowerCase();
    return lines.filter((l) => l.toLowerCase().includes(q));
  }

  async inspect(opts: { parser: ParserMode; savePath?: string }): Promise<ScreenState> {
    const focus = this.getFocusInfo();

    if (opts.parser === "a11y" || opts.parser === "auto") {
      try {
        const xml = this.shell(
          "uiautomator dump /sdcard/.tv_ctrl_ui.xml >/dev/null 2>&1 && cat /sdcard/.tv_ctrl_ui.xml && rm -f /sdcard/.tv_ctrl_ui.xml",
          12_000,
        );
        if (xml.includes("<hierarchy")) {
          const parsed = parseAndroidUiXml(xml, { app: focus.app, window: focus.window });
          if (opts.savePath) {
            writeFileSync(opts.savePath, this.screencap());
          }
          if (opts.parser === "a11y" || parsed.items.length > 0) {
            return parsed;
          }
        }
      } catch (err) {
        if (opts.parser === "a11y") {
          throw err;
        }
      }
    }

    const png = this.screencap();
    const tmpPath = opts.savePath ?? makeTempPngPath("tv-gtv");
    writeFileSync(tmpPath, png);
    try {
      return await parsePngFile(tmpPath, opts.parser === "auto" ? "auto" : opts.parser, {
        target: "gtv",
        app: focus.app,
        window: focus.window,
      });
    } finally {
      if (!opts.savePath && existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    }
  }
}

interface VetroExecResponse {
  ok: boolean;
  exit_code: number;
  timed_out: boolean;
  output: string;
  stderr: string;
  error?: string;
}

interface SamsungWindowInfo {
  winId: string;
  pid: number;
  width: number;
  height: number;
  focused: boolean;
  visible: boolean;
  title: string;
}

class SamsungTvClient {
  readonly baseUrl: string;
  readonly token: string;

  constructor(
    ip = env.SAMSUNG_TV_IP,
    port = env.SAMSUNG_TV_VETRO_PORT,
    token = env.SAMSUNG_TV_VETRO_TOKEN,
  ) {
    if (!token) {
      throw new Error(
        "SAMSUNG_TV_VETRO_TOKEN is not set. Store it in env-manager (.env.local) and run `env-manager gen --local`.",
      );
    }
    this.baseUrl = `http://${ip}:${port}`;
    this.token = token;
  }

  private async request<T>(
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<T> {
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (method === "POST" && body !== undefined) {
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${route}`, init);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `Vetro ${method} ${route} returned non-JSON (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : text.slice(0, 200);
      throw new Error(`Vetro ${method} ${route} failed (${res.status}): ${errMsg}`);
    }
    return parsed as T;
  }

  async exec(cmd: string, timeoutMs = 15_000): Promise<VetroExecResponse> {
    return this.request<VetroExecResponse>("POST", "/exec", { cmd }, timeoutMs);
  }

  resolveKey(raw: string): string {
    const lower = raw.toLowerCase();
    if (SAMSUNG_KEY_MAP[lower]) return SAMSUNG_KEY_MAP[lower];
    return raw;
  }

  async sendKey(raw: string): Promise<void> {
    await this.sendKeyBurst(raw, 1);
  }

  async sendKeyBurst(raw: string, count: number, gapSec = 0.14): Promise<void> {
    const key = this.resolveKey(raw);
    if (SAMSUNG_VETRO_ROUTED_KEYS.has(key)) {
      for (let i = 0; i < count; i++) {
        const res = await this.request<{ ok: boolean; error?: string }>("POST", "/control", {
          key,
        });
        if (!res.ok) {
          throw new Error(`Samsung key ${key} failed: ${res.error ?? "unknown error"}`);
        }
        if (i + 1 < count) await sleep(Math.round(gapSec * 1000));
      }
      return;
    }
    if (!/^[A-Za-z0-9_]+$/.test(key)) {
      throw new Error(`Invalid Samsung key name "${key}"`);
    }
    // Single virtual-keyboard init/deinit burst for fast multi-step navigation on Tizen 10 NUI apps.
    const presses = Array.from(
      { length: count },
      () => `winfo -keygen --name=${key} >/dev/null 2>&1; sleep ${gapSec}`,
    ).join("; ");
    const res = await this.exec(
      `winfo -init_device --type=keyboard --name=TV_Ctrl >/dev/null 2>&1; sleep 0.05; ${presses}; winfo -deinit_device >/dev/null 2>&1`,
      Math.max(10_000, count * 600 + 3_000),
    );
    if (res.exit_code !== 0) {
      throw new Error(`Samsung winfo -keygen ${key} x${count} failed: ${res.stderr || res.output}`);
    }
  }

  async holdKey(raw: string, holdMs = 1200): Promise<void> {
    const key = this.resolveKey(raw);
    if (!/^[A-Za-z0-9_]+$/.test(key)) {
      throw new Error(`Invalid Samsung key name "${key}"`);
    }
    const holdSec = Math.max(0.2, Math.min(5, holdMs / 1000)).toFixed(2);
    const res = await this.exec(
      `winfo -init_device --type=keyboard --name=TV_Ctrl >/dev/null 2>&1; sleep 0.05; winfo -keygen --name=${key} --state=down >/dev/null 2>&1; sleep ${holdSec}; winfo -keygen --name=${key} --state=up >/dev/null 2>&1; sleep 0.05; winfo -deinit_device >/dev/null 2>&1`,
      holdMs + 6_000,
    );
    if (res.exit_code !== 0) {
      throw new Error(`Samsung holdKey ${key} failed: ${res.stderr || res.output}`);
    }
  }

  async getWindows(): Promise<SamsungWindowInfo[]> {
    const res = await this.exec("winfo -topvwins");
    const windows: SamsungWindowInfo[] = [];
    // Parse only the first table (evas object list) before the duplicate EC list.
    const evasSection = res.output.split("Top level windows in EC list")[0] ?? res.output;
    for (const line of evasSection.split("\n")) {
      const m =
        /^\s*\d+\s+(0x[0-9a-f]+)\s+\d+\s+(\d+)\s+(\d+)\s+(\d+)\s+-?\d+\s+-?\d+\s+\d+\s+(O?)\s+\S*\s+\d+\s+-?\d+\s+-?\d+\s+-?\d+\s+([01])\s+([VN])\s+\d+\s+\S+\s+\S+\s+(.+?)\s*$/.exec(
          line,
        );
      if (!m) continue;
      windows.push({
        winId: m[1],
        pid: Number(m[2]),
        width: Number(m[3]),
        height: Number(m[4]),
        focused: m[5] === "O",
        visible: m[6] === "1" && m[7] === "V",
        title: m[8],
      });
    }
    return windows;
  }

  async status() {
    const [screen, inputs, tvSettings, windows] = await Promise.all([
      this.request<Record<string, unknown>>("GET", "/screen"),
      this.request<{ items?: Array<{ name: string; connected?: boolean; sourceType: number }> }>(
        "GET",
        "/inputs?refresh=1",
      ),
      this.request<{
        items?: Array<{ id: string; label: string; value: unknown; writable: boolean }>;
      }>("GET", "/tv-settings"),
      this.getWindows().catch(() => []),
    ]);
    const focusedWin =
      windows.find((w) => w.focused) ?? windows.find((w) => w.visible && w.width >= 100);
    const pictureSummary = Object.fromEntries(
      (tvSettings.items ?? [])
        .filter((it) =>
          ["backlight", "contrast", "sharpness", "color", "pictureMode"].includes(it.id),
        )
        .map((it) => [it.id, it.value]),
    );
    return {
      target: "samsung" as const,
      url: this.baseUrl,
      vetro: screen,
      focusedWindow: focusedWin?.title ?? null,
      connectedInputs: (inputs.items ?? []).filter((i) => i.connected).map((i) => i.name),
      picture: pictureSummary,
    };
  }

  async openApp(app: string): Promise<{ launched: string }> {
    const lower = app.toLowerCase();
    if (lower === "home") {
      await this.sendKey("home");
      return { launched: "XF86Home" };
    }
    if (/^hdmi[1-4]$/.test(lower)) {
      await this.sendKey(lower);
      return { launched: lower.toUpperCase() };
    }
    const appId = SAMSUNG_APP_ALIASES[lower] ?? app;
    await this.exec(`app_launcher -s ${shellQuote(appId)}`);

    // Wait past Samsung's Launchscreen Winsys splash and until the real UI window maps.
    let retried = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const wins = await this.getWindows();
      const focused = wins.find((w) => w.focused && w.visible && w.width >= 300);
      if (
        focused &&
        focused.title !== "Launchscreen Winsys" &&
        !focused.title.startsWith("tv-viewer")
      ) {
        await sleep(400);
        break;
      }
      if (appId === "org.tizen.menu" && !retried && deadline - Date.now() < 3200) {
        retried = true;
        await this.exec(`app_launcher -s ${shellQuote(appId)}`);
      }
      await sleep(250);
    }
    return { launched: appId };
  }

  async captureOsdPng(): Promise<{ png: Buffer; focusedWindow?: string; hasOsd: boolean }> {
    const wins = await this.getWindows();
    const focusedWin = wins.find((w) => w.focused);
    const osdWin = wins.find(
      (w) =>
        w.visible &&
        w.width >= 200 &&
        !w.title.startsWith("tv-viewer") &&
        w.title !== "AutoDetection" &&
        w.title !== "tvvideosink-area" &&
        !w.title.startsWith("Subsurface"),
    );

    const INLINE_LIMIT = 240_000;
    const CHUNK_BYTES = 240_000;
    const dumpRes = await this.exec(
      `rm -f /tmp/tv_ctrl.png; winfo -dump_screen -p /tmp/ -n tv_ctrl.png >/dev/null 2>&1; SIZE=$(wc -c < /tmp/tv_ctrl.png 2>/dev/null || echo 0); echo "SIZE:$SIZE"; if [ "$SIZE" -gt 0 ] && [ "$SIZE" -le ${INLINE_LIMIT} ]; then base64 /tmp/tv_ctrl.png | tr -d '\\n'; rm -f /tmp/tv_ctrl.png; fi`,
      15_000,
    );

    const lines = dumpRes.output.split("\n");
    const sizeMatch = /^SIZE:\s*(\d+)/.exec(lines[0] ?? "");
    const size = sizeMatch ? Number(sizeMatch[1]) : 0;
    let png: Buffer;

    if (size === 0) {
      png = Buffer.alloc(0);
    } else if (size <= INLINE_LIMIT) {
      png = Buffer.from(lines.slice(1).join("").trim(), "base64");
    } else {
      const chunks: Buffer[] = [];
      try {
        const totalChunks = Math.ceil(size / CHUNK_BYTES);
        for (let idx = 0; idx < totalChunks; idx++) {
          const chunkRes = await this.exec(
            `dd if=/tmp/tv_ctrl.png bs=${CHUNK_BYTES} skip=${idx} count=1 2>/dev/null | base64 | tr -d '\\n'`,
            12_000,
          );
          chunks.push(Buffer.from(chunkRes.output.trim(), "base64"));
        }
      } finally {
        await this.exec("rm -f /tmp/tv_ctrl.png", 5_000).catch(() => {});
      }
      png = Buffer.concat(chunks);
    }

    const validPng =
      png.length >= 24 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47;
    if (!validPng && size > 0) {
      throw new Error(`Samsung OSD capture produced invalid PNG (${png.length}/${size} bytes)`);
    }

    const hasOsd = validPng && (Boolean(osdWin) || png.length > 12_000);
    return {
      png,
      focusedWindow: focusedWin?.title ?? osdWin?.title,
      hasOsd,
    };
  }

  async inspect(opts: { parser: ParserMode; savePath?: string }): Promise<ScreenState> {
    const cap = await this.captureOsdPng();
    if (opts.savePath) {
      writeFileSync(opts.savePath, cap.png);
    }
    if (!cap.hasOsd) {
      return {
        target: "samsung",
        source: "window",
        app: cap.focusedWindow ?? "tv-viewer",
        window: cap.focusedWindow ?? "tv-viewer",
        title: "No Samsung OSD menu open (showing live HDMI/TV input)",
        scrollable: false,
        items: [],
        fingerprint: buildFingerprint(undefined, []),
      };
    }

    const tmpPath = opts.savePath ?? makeTempPngPath("tv-samsung");
    if (!opts.savePath) {
      writeFileSync(tmpPath, cap.png);
    }
    try {
      const effectiveParser = opts.parser === "a11y" ? "ocr" : opts.parser;
      return await parsePngFile(tmpPath, effectiveParser, {
        target: "samsung",
        app: cap.focusedWindow,
        window: cap.focusedWindow,
      });
    } finally {
      if (!opts.savePath && existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    }
  }

  async listSettings(filter?: string) {
    const [tvSettings, tvMenu] = await Promise.all([
      this.request<{
        items: Array<{
          id: string;
          label: string;
          group: string;
          value: unknown;
          writable: boolean;
          min?: number;
          max?: number;
          options?: string[] | null;
        }>;
      }>("GET", "/tv-settings"),
      filter
        ? this.request<{
            items: Array<{ id: string; group: string | null; vconfKey: string; readable: boolean }>;
          }>("GET", "/tv-menu")
        : Promise.resolve({ items: [] }),
    ]);

    const q = filter?.toLowerCase();
    const direct = q
      ? tvSettings.items.filter(
          (i) => i.id.toLowerCase().includes(q) || i.label.toLowerCase().includes(q),
        )
      : tvSettings.items;
    const menuCatalog = q
      ? tvMenu.items
          .filter(
            (i) =>
              i.id.toLowerCase().includes(q) ||
              i.vconfKey.toLowerCase().includes(q) ||
              (i.group ?? "").toLowerCase().includes(q),
          )
          .slice(0, 30)
      : [];

    return { direct, menuCatalog };
  }

  async setSetting(id: string, value: number) {
    const current = await this.request<{
      items: Array<{ id: string; value: number; writable: boolean; min?: number; max?: number }>;
    }>("GET", "/tv-settings");
    const item = current.items.find((i) => i.id === id);
    if (!item) {
      throw new Error(
        `Unknown Samsung setting "${id}". Run \`tv-controller -t samsung setting list\` to see available IDs.`,
      );
    }
    if (!item.writable) {
      throw new Error(
        `Samsung setting "${id}" is read-only in Vetro (current value: ${item.value}).`,
      );
    }
    return this.request<Record<string, unknown>>("POST", "/tv-settings", {
      id,
      value,
      expected: item.value,
    });
  }

  async vconfGet(key: string, layer: "system" | "user" = "system"): Promise<string> {
    const res = await this.exec(`buxton2ctl get ${layer} ${shellQuote(key)} 2>&1`);
    if (res.exit_code !== 0) {
      throw new Error(`vconf get ${layer}/${key} failed: ${(res.output || res.stderr).trim()}`);
    }
    return res.output.trim();
  }

  async vconfSet(
    key: string,
    value: string,
    type: "string" | "int32" | "bool" = "string",
    layer: "system" | "user" = "system",
  ): Promise<string> {
    const cmdName = type === "int32" ? "set-int32" : type === "bool" ? "set-bool" : "set-string";
    const res = await this.exec(
      `buxton2ctl ${cmdName} ${layer} ${shellQuote(key)} ${shellQuote(value)} 2>&1 && buxton2ctl get ${layer} ${shellQuote(key)} 2>&1`,
    );
    if (res.exit_code !== 0) {
      throw new Error(`vconf set ${layer}/${key} failed: ${(res.output || res.stderr).trim()}`);
    }
    return res.output.trim();
  }
}

interface NavStepTrace {
  query: string;
  matched: string;
  ref: string;
  selected: boolean;
  keysSent: string[];
  attempts: number;
}

async function runKeySequence(
  target: TvTarget,
  tokens: string[],
  defaultDelayMs: number,
): Promise<string[]> {
  const gtv = target === "gtv" ? new GtvClient() : undefined;
  const samsung = target === "samsung" ? new SamsungTvClient() : undefined;
  const sent: string[] = [];

  for (const token of tokens) {
    const waitMatch = /^wait:(\d+)$/i.exec(token);
    if (waitMatch) {
      await sleep(Number(waitMatch[1]));
      sent.push(token);
      continue;
    }

    const holdMatch = /^([^:]+):hold(?::(\d+))?$/i.exec(token);
    if (holdMatch) {
      const keyName = holdMatch[1];
      const holdMs = holdMatch[2] ? Number(holdMatch[2]) : 1200;
      if (gtv) gtv.holdKey(keyName);
      else if (samsung) await samsung.holdKey(keyName, holdMs);
      sent.push(token);
      await sleep(Math.max(defaultDelayMs, 400));
      continue;
    }

    const repeatMatch = /^([^:]+):(\d+)$/.exec(token);
    const keyName = repeatMatch ? repeatMatch[1] : token;
    const count = repeatMatch ? Number(repeatMatch[2]) : 1;
    if (count < 1 || count > 50) {
      throw new Error(`Invalid repeat count in "${token}" (must be 1..50).`);
    }

    if (gtv) gtv.sendKeyBurst(keyName, count);
    else if (samsung)
      await samsung.sendKeyBurst(keyName, count, Math.max(0.08, defaultDelayMs / 1000));

    sent.push(count > 1 ? `${keyName}:${count}` : keyName);
    const pause =
      keyName === "ok" || keyName === "enter" || keyName === "back" || keyName === "home"
        ? Math.max(defaultDelayMs, 500)
        : defaultDelayMs;
    await sleep(pause);
  }
  return sent;
}

async function navigateToTargets(opts: {
  target: TvTarget;
  steps: string[];
  from: StartFrom;
  selectLast: boolean;
  parser: ParserMode;
  maxSteps: number;
  settleMs: number;
}): Promise<{ trace: NavStepTrace[]; finalScreen: ScreenState }> {
  const gtv = opts.target === "gtv" ? new GtvClient() : undefined;
  const samsung = opts.target === "samsung" ? new SamsungTvClient() : undefined;

  const inspectScreen = async (): Promise<ScreenState> => {
    if (gtv) return gtv.inspect({ parser: opts.parser });
    return samsung!.inspect({ parser: opts.parser });
  };

  const sendKeyBurst = async (key: string, count = 1): Promise<void> => {
    if (gtv) gtv.sendKeyBurst(key, count);
    else await samsung!.sendKeyBurst(key, count);
  };

  if (opts.from === "home") {
    await sendKeyBurst("home", 1);
    await sleep(opts.settleMs);
  } else if (opts.from === "settings") {
    if (gtv) gtv.openApp("settings", { fresh: true });
    else await samsung!.openApp("settings");
    await sleep(opts.settleMs);
  }

  const trace: NavStepTrace[] = [];
  let screen = await inspectScreen();

  for (let stepIdx = 0; stepIdx < opts.steps.length; stepIdx++) {
    const query = opts.steps[stepIdx];
    const shouldSelect = stepIdx < opts.steps.length - 1 || opts.selectLast;
    const keysSent: string[] = [];
    let matchedItem: ScreenItem | undefined;
    let stuckCount = 0;
    let scrollDir: DirectionKey = "down";
    let reversedScroll = false;

    for (let attempt = 1; attempt <= opts.maxSteps; attempt++) {
      const candidate = matchScreenItem(screen.items, query);

      if (candidate) {
        matchedItem = candidate;
        const plan = planDirectionStep(screen, candidate);
        if (plan.action === "ok") {
          if (shouldSelect) {
            await sendKeyBurst("ok", 1);
            keysSent.push("ok");
            await sleep(opts.settleMs);
            screen = await inspectScreen();
          }
          trace.push({
            query,
            matched: candidate.label,
            ref: candidate.ref,
            selected: shouldSelect,
            keysSent,
            attempts: attempt,
          });
          break;
        }

        const dirKey = plan.key!;
        // Use batched burst on first approach; drop to single steps if we had to recover from a stuck move.
        const count = stuckCount === 0 ? plan.count : 1;
        const prevFp = screen.fingerprint;
        await sendKeyBurst(dirKey, count);
        keysSent.push(count > 1 ? `${dirKey}:${count}` : dirKey);
        const moveDelayMs =
          opts.target === "samsung" ? Math.min(opts.settleMs, 600) : Math.min(opts.settleMs, 280);
        await sleep(moveDelayMs);
        screen = await inspectScreen();

        if (screen.fingerprint === prevFp) {
          stuckCount += 1;
          // Try perpendicular axis if primary move was blocked (e.g. header pill vs vertical list).
          if (stuckCount === 1) {
            const fallbackDir: DirectionKey =
              dirKey === "down" || dirKey === "up"
                ? candidate.center[0] >= (screen.items.find((i) => i.focused)?.center[0] ?? 0)
                  ? "right"
                  : "left"
                : candidate.center[1] >= (screen.items.find((i) => i.focused)?.center[1] ?? 0)
                  ? "down"
                  : "up";
            await sendKeyBurst(fallbackDir, 1);
            keysSent.push(fallbackDir);
            await sleep(moveDelayMs);
            screen = await inspectScreen();
          } else if (stuckCount >= 3) {
            throw new Error(
              `Navigation stuck trying to focus "${query}" (current focus: "${screen.focused ?? "none"}"). Visible items:\n${formatScreenText(screen)}`,
            );
          }
        } else {
          stuckCount = 0;
        }
      } else {
        // Target not currently visible: scroll in small bursts to traverse long lists quickly.
        const prevFp = screen.fingerprint;
        const scrollBurst = screen.items.length >= 6 ? 3 : 1;
        await sendKeyBurst(scrollDir, scrollBurst);
        keysSent.push(scrollBurst > 1 ? `${scrollDir}:${scrollBurst}` : scrollDir);
        await sleep(
          opts.target === "samsung" ? Math.min(opts.settleMs, 550) : Math.min(opts.settleMs, 280),
        );
        screen = await inspectScreen();

        if (screen.fingerprint === prevFp) {
          stuckCount += 1;
          if (!reversedScroll) {
            scrollDir = "up";
            reversedScroll = true;
            stuckCount = 0;
          } else if (stuckCount >= 2) {
            throw new Error(
              `Could not find "${query}" on screen after scrolling. Visible items:\n${formatScreenText(screen)}`,
            );
          }
        } else {
          stuckCount = 0;
        }
      }

      if (attempt === opts.maxSteps) {
        throw new Error(
          `Reached max steps (${opts.maxSteps}) looking for "${query}". Current screen:\n${formatScreenText(screen)}`,
        );
      }
    }

    if (!matchedItem) {
      throw new Error(`Could not match "${query}". Current screen:\n${formatScreenText(screen)}`);
    }
  }

  return { trace, finalScreen: screen };
}

function outputResult(data: unknown, asJson: boolean, humanText?: string): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else if (humanText !== undefined) {
    console.log(humanText);
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

await createScript("tv-controller")
  .usage("Usage: $0 [--target gtv|samsung] [--json] <command> [options]")
  .option("target", {
    alias: "t",
    type: "string",
    choices: ["gtv", "samsung"] as const,
    default: "gtv" as const,
    describe: "Target TV device (gtv = Google TV Streamer via ADB, samsung = QN90H via Vetro)",
  })
  .option("json", {
    type: "boolean",
    default: false,
    describe: "Output machine-readable JSON",
  })
  .command(
    "status",
    "Show live status of Google TV and/or Samsung TV",
    (y) =>
      y.option("all", {
        type: "boolean",
        default: false,
        describe: "Query both Google TV and Samsung TV together",
      }),
    async (argv) => {
      if (argv.all) {
        const [gtv, samsung] = await Promise.all([
          new GtvClient().status().catch((e) => ({ target: "gtv", error: String(e) })),
          new SamsungTvClient().status().catch((e) => ({ target: "samsung", error: String(e) })),
        ]);
        outputResult({ gtv, samsung }, argv.json);
        return;
      }
      const data =
        argv.target === "gtv"
          ? await new GtvClient().status()
          : await new SamsungTvClient().status();
      outputResult(data, argv.json);
    },
  )
  .command(
    ["inspect", "screen"],
    "Read the current TV UI as compact structured text/JSON (a11y tree, local Vision OCR, or Gemini)",
    (y) =>
      y
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "a11y", "ocr", "gemini"] as const,
          default: "auto" as const,
          describe:
            "UI extraction strategy (auto prefers a11y on GTV and local Vision OCR on Samsung)",
        })
        .option("save", {
          type: "string",
          describe: "Optional path to also save the raw PNG screenshot",
        })
        .option("raw", {
          type: "boolean",
          default: false,
          describe: "Include pixel bounding boxes in text output",
        }),
    async (argv) => {
      const screen =
        argv.target === "gtv"
          ? await new GtvClient().inspect({ parser: argv.parser, savePath: argv.save })
          : await new SamsungTvClient().inspect({ parser: argv.parser, savePath: argv.save });
      outputResult(screen, argv.json, formatScreenText(screen, { raw: argv.raw }));
    },
  )
  .command(
    ["navigate <steps..>", "nav <steps..>"],
    'Multi-step menu navigation with batched D-pad jumps (e.g. `nav "Display & Sound" "Picture"`)',
    (y) =>
      y
        .positional("steps", {
          type: "string",
          array: true,
          demandOption: true,
          describe: "Ordered menu labels or @eN refs to navigate through",
        })
        .option("from", {
          type: "string",
          choices: ["current", "home", "settings"] as const,
          default: "current" as const,
          describe: "Where to start navigation from",
        })
        .option("select-last", {
          type: "boolean",
          default: true,
          describe: "Press OK on the final matched item (--no-select-last stops after focusing it)",
        })
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "a11y", "ocr", "gemini"] as const,
          default: "auto" as const,
          describe: "UI extraction strategy",
        })
        .option("max-steps", {
          type: "number",
          default: 30,
          describe: "Max inspection cycles per menu hop",
        })
        .option("settle-ms", {
          type: "number",
          describe: "Delay after selecting a menu item (ms)",
        }),
    async (argv) => {
      const settleMs = argv.settleMs ?? (argv.target === "samsung" ? 1100 : 700);
      const result = await navigateToTargets({
        target: argv.target,
        steps: argv.steps,
        from: argv.from,
        selectLast: argv.selectLast,
        parser: argv.parser,
        maxSteps: argv.maxSteps,
        settleMs,
      });

      const summaryLines = [
        ...result.trace.map(
          (t, idx) =>
            `Step ${idx + 1}: "${t.query}" -> ${t.matched} (${t.ref}) [${t.keysSent.join(" ") || "already focused"}]`,
        ),
        "",
        formatScreenText(result.finalScreen),
      ];
      outputResult(result, argv.json, summaryLines.join("\n"));
    },
  )
  .command(
    "focus <item>",
    "Move D-pad focus to a visible or scrollable item without pressing OK",
    (y) =>
      y
        .positional("item", { type: "string", demandOption: true, describe: "Label or @eN ref" })
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "a11y", "ocr", "gemini"] as const,
          default: "auto" as const,
        })
        .option("max-steps", { type: "number", default: 30 }),
    async (argv) => {
      const result = await navigateToTargets({
        target: argv.target,
        steps: [argv.item],
        from: "current",
        selectLast: false,
        parser: argv.parser,
        maxSteps: argv.maxSteps,
        settleMs: argv.target === "samsung" ? 900 : 550,
      });
      outputResult(result, argv.json, formatScreenText(result.finalScreen));
    },
  )
  .command(
    "select <item>",
    "Focus an item on the current screen and press OK",
    (y) =>
      y
        .positional("item", { type: "string", demandOption: true, describe: "Label or @eN ref" })
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "a11y", "ocr", "gemini"] as const,
          default: "auto" as const,
        })
        .option("max-steps", { type: "number", default: 30 }),
    async (argv) => {
      const result = await navigateToTargets({
        target: argv.target,
        steps: [argv.item],
        from: "current",
        selectLast: true,
        parser: argv.parser,
        maxSteps: argv.maxSteps,
        settleMs: argv.target === "samsung" ? 1100 : 700,
      });
      outputResult(result, argv.json, formatScreenText(result.finalScreen));
    },
  )
  .command(
    ["keys <sequence..>", "key <sequence..>"],
    "Send remote keys (supports repeats like down:3, long-press ok:hold, and wait:800)",
    (y) =>
      y
        .positional("sequence", {
          type: "string",
          array: true,
          demandOption: true,
          describe: "Keys, e.g. down:3 ok:hold wait:700 back",
        })
        .option("delay-ms", {
          type: "number",
          default: 220,
          describe: "Default pause between keys in ms",
        })
        .option("inspect", {
          type: "boolean",
          default: false,
          describe: "Inspect and print the resulting screen after the sequence finishes",
        })
        .option("raw", {
          type: "boolean",
          default: false,
          describe: "Include pixel bounding boxes when used with --inspect",
        })
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "a11y", "ocr", "gemini"] as const,
          default: "auto" as const,
        }),
    async (argv) => {
      const sent = await runKeySequence(argv.target, argv.sequence, argv.delayMs);
      if (argv.inspect) {
        await sleep(argv.target === "samsung" ? 700 : 350);
        const screen =
          argv.target === "gtv"
            ? await new GtvClient().inspect({ parser: argv.parser })
            : await new SamsungTvClient().inspect({ parser: argv.parser });
        outputResult(
          { sent, screen },
          argv.json,
          `Sent: ${sent.join(" ")}\n\n${formatScreenText(screen, { raw: argv.raw })}`,
        );
        return;
      }
      outputResult(
        { target: argv.target, sent },
        argv.json,
        `Sent (${argv.target}): ${sent.join(" ")}`,
      );
    },
  )
  .command(
    "type <text>",
    "Type text into the focused Google TV input field",
    (y) =>
      y.positional("text", { type: "string", demandOption: true }).option("submit", {
        type: "boolean",
        default: false,
        describe: "Press Enter after typing",
      }),
    (argv) => {
      if (argv.target !== "gtv") {
        throw new Error("`type` is only supported on --target gtv.");
      }
      new GtvClient().typeText(argv.text, argv.submit);
      outputResult(
        { ok: true, typed: argv.text, submit: argv.submit },
        argv.json,
        `Typed "${argv.text}"${argv.submit ? " + Enter" : ""}`,
      );
    },
  )
  .command(
    "open <app>",
    "Launch an app or Settings screen directly by alias, package name, or Tizen AppID",
    (y) =>
      y
        .positional("app", {
          type: "string",
          demandOption: true,
          describe:
            "App alias (e.g. smarttube, projectivy, settings, display, artemis, wholphin, universal-remote) or package/appId",
        })
        .option("inspect", {
          type: "boolean",
          default: false,
          describe: "Wait until rendered and print the structured UI after launch",
        })
        .option("raw", {
          type: "boolean",
          default: false,
          describe: "Include pixel bounding boxes when used with --inspect",
        })
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "a11y", "ocr", "gemini"] as const,
          default: "auto" as const,
        }),
    async (argv) => {
      const res =
        argv.target === "gtv"
          ? new GtvClient().openApp(argv.app)
          : await new SamsungTvClient().openApp(argv.app);
      if (argv.inspect) {
        await sleep(argv.target === "samsung" ? 300 : 800);
        const screen =
          argv.target === "gtv"
            ? await new GtvClient().inspect({ parser: argv.parser })
            : await new SamsungTvClient().inspect({ parser: argv.parser });
        outputResult(
          { ...res, screen },
          argv.json,
          `Opened ${res.launched}\n\n${formatScreenText(screen, { raw: argv.raw })}`,
        );
        return;
      }
      outputResult(res, argv.json, `Opened ${res.launched}`);
    },
  )
  .command(
    "hdmi <port>",
    "Switch the Samsung TV directly to HDMI 1-4 or TV",
    (y) =>
      y.positional("port", {
        type: "string",
        choices: ["1", "2", "3", "4", "tv"] as const,
        demandOption: true,
      }),
    async (argv) => {
      const key = argv.port === "tv" ? "tv" : `hdmi${argv.port}`;
      await new SamsungTvClient().sendKey(key);
      outputResult(
        { ok: true, input: key.toUpperCase() },
        argv.json,
        `Switched Samsung TV to ${key.toUpperCase()}`,
      );
    },
  )
  .command(
    "setting <action> [key] [value]",
    "Read or write TV settings directly without navigating menus (Vetro on Samsung, Android settings on GTV)",
    (y) =>
      y
        .positional("action", {
          type: "string",
          choices: ["list", "get", "set"] as const,
          demandOption: true,
        })
        .positional("key", {
          type: "string",
          describe: "Setting ID/key (or filter substring for `list`)",
        })
        .positional("value", { type: "string", describe: "New value for `set`" })
        .option("namespace", {
          type: "string",
          choices: ["system", "secure", "global"] as const,
          default: "global" as const,
          describe: "Android settings namespace (for --target gtv)",
        }),
    async (argv) => {
      if (argv.target === "samsung") {
        const client = new SamsungTvClient();
        if (argv.action === "list") {
          const data = await client.listSettings(argv.key);
          const lines = data.direct.map(
            (i) =>
              `${i.id.padEnd(18)} = ${String(i.value).padEnd(8)} (${i.label}${i.writable ? `, writable ${i.min}..${i.max}` : ", read-only"})`,
          );
          if (data.menuCatalog.length > 0) {
            lines.push("", `Menu catalog matches (${data.menuCatalog.length}):`);
            for (const m of data.menuCatalog) {
              lines.push(`  ${m.id} (${m.vconfKey})`);
            }
          }
          outputResult(data, argv.json, lines.join("\n"));
          return;
        }
        if (!argv.key) throw new Error("Missing setting key.");
        if (argv.action === "get") {
          const data = await client.listSettings(argv.key);
          const exact = data.direct.find((i) => i.id === argv.key) ?? data.direct[0];
          if (!exact) throw new Error(`Setting "${argv.key}" not found.`);
          outputResult(exact, argv.json, `${exact.id} = ${exact.value} (${exact.label})`);
          return;
        }
        if (argv.value === undefined) throw new Error("Missing value for `setting set`.");
        const num = Number(argv.value);
        if (!Number.isInteger(num)) {
          throw new Error(`Samsung TV setting values must be integers; got "${argv.value}".`);
        }
        const res = await client.setSetting(argv.key, num);
        outputResult(res, argv.json);
        return;
      }

      const gtv = new GtvClient();
      if (argv.action === "list") {
        const lines = gtv.listSettings(argv.namespace, argv.key);
        outputResult(lines, argv.json, lines.join("\n"));
        return;
      }
      if (!argv.key) throw new Error("Missing setting key.");
      if (argv.action === "get") {
        const val = gtv.getSetting(argv.namespace, argv.key);
        outputResult(
          { namespace: argv.namespace, key: argv.key, value: val },
          argv.json,
          `${argv.key} = ${val}`,
        );
        return;
      }
      if (argv.value === undefined) throw new Error("Missing value for `setting set`.");
      gtv.setSetting(argv.namespace, argv.key, argv.value);
      outputResult(
        { ok: true, namespace: argv.namespace, key: argv.key, value: argv.value },
        argv.json,
        `Set ${argv.namespace}/${argv.key} = ${argv.value}`,
      );
    },
  )
  .command(
    "vconf <action> <key> [value]",
    "Read or write Samsung Tizen buxton2/vconf keys directly via Vetro root",
    (y) =>
      y
        .positional("action", {
          type: "string",
          choices: ["get", "set"] as const,
          demandOption: true,
        })
        .positional("key", {
          type: "string",
          demandOption: true,
          describe: "e.g. db/source-list/source-name",
        })
        .positional("value", { type: "string", describe: "Value for `set`" })
        .option("layer", {
          type: "string",
          choices: ["system", "user"] as const,
          default: "system" as const,
        })
        .option("type", {
          type: "string",
          choices: ["string", "int32", "bool"] as const,
          default: "string" as const,
          describe: "Value type for `set`",
        }),
    async (argv) => {
      const client = new SamsungTvClient();
      if (argv.action === "get") {
        const out = await client.vconfGet(argv.key, argv.layer);
        outputResult({ layer: argv.layer, key: argv.key, output: out }, argv.json, out);
        return;
      }
      if (argv.value === undefined) throw new Error("Missing value for `vconf set`.");
      const out = await client.vconfSet(argv.key, argv.value, argv.type, argv.layer);
      outputResult({ ok: true, layer: argv.layer, key: argv.key, output: out }, argv.json, out);
    },
  )
  .command(
    "exec <cmd>",
    "Run a shell command directly on the target TV (ADB shell on GTV, Vetro root /exec on Samsung)",
    (y) => y.positional("cmd", { type: "string", demandOption: true }),
    async (argv) => {
      if (argv.target === "gtv") {
        const output = new GtvClient().shell(argv.cmd, 20_000);
        outputResult({ target: "gtv", output }, argv.json, output.trimEnd());
        return;
      }
      const res = await new SamsungTvClient().exec(argv.cmd, 20_000);
      outputResult(res, argv.json, (res.output || res.stderr).trimEnd());
    },
  )
  .command(
    "parse-image <path>",
    "Parse any TV screenshot or camera photo into structured menu items + focused element",
    (y) =>
      y
        .positional("path", { type: "string", demandOption: true })
        .option("parser", {
          alias: "p",
          type: "string",
          choices: ["auto", "ocr", "gemini"] as const,
          default: "auto" as const,
        })
        .option("raw", { type: "boolean", default: false }),
    async (argv) => {
      if (!existsSync(argv.path)) {
        throw new Error(`Image file not found: ${argv.path}`);
      }
      const screen = await parsePngFile(argv.path, argv.parser, { target: argv.target });
      outputResult(screen, argv.json, formatScreenText(screen, { raw: argv.raw }));
    },
  )
  .demandCommand(1, "Specify a command (run `tv-controller --help` for usage).")
  .parseAsync();
