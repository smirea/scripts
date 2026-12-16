#!/usr/bin/env bun
import { createScript } from "./utils/createScript";

import crypto from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import os from "node:os";

import env from "./env";

const PREFIX_6699 = 0x00006699;
const SUFFIX_6699 = 0x00009966;
const VERSION_35_HEADER = Buffer.concat([Buffer.from("3.5"), Buffer.alloc(12)]);
const UDP_DISCOVERY_KEY = crypto.createHash("md5").update("yGAdlopoPVldABfn").digest();

const CMD_SESS_KEY_NEG_START = 0x03;
const CMD_SESS_KEY_NEG_RESP = 0x04;
const CMD_SESS_KEY_NEG_FINISH = 0x05;
const CMD_CONTROL_NEW = 0x0d;
const CMD_DP_QUERY_NEW = 0x10;

const SYNC_MODES = {
  low: "80000000000000000000000000000000",
  medium: "81000000000000000000000000000000",
  high: "82000000000000000000000000000000",
} as const;

const SCENES = {
  rainbow: "86000000000000000000000000000000",
  fire: "87000000000000000000000000000000",
  read: "88000000000000000000000000000000",
  firework: "89000000000000000000000000000000",
  star: "90000000000000000000000000000000",
  drip: "91000000000000000000000000000000",
  particle: "92000000000000000000000000000000",
  flow: "93000000000000000000000000000000",
  ball: "94000000000000000000000000000000",
  swing: "95000000000000000000000000000000",
  breath: "96000000000000000000000000000000",
  color: "97000000000000000000000000000000",
  "music-classic": "98000000000000000000000000000000",
  "music-pop": "99000000000000000000000000000000",
  "music-rock": "9A000000000000000000000000000000",
  "music-absolute": "9B000000000000000000000000000000",
  "music-electronic": "9C000000000000000000000000000000",
  "music-ambient": "9D000000000000000000000000000000",
} as const;

const MODE_LABELS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(SYNC_MODES).map(([k, v]) => [v, `sync:${k}`])),
  ...Object.fromEntries(Object.entries(SCENES).map(([k, v]) => [v, `scene:${k}`])),
};

const SATURATION_VALUES = ["low", "middle", "high"] as const;
const ORIENTATIONS = { left: 0, right: 1 } as const;

type DpsMap = Record<string, unknown>;

interface DeviceConfig {
  ip: string;
  localKey: Buffer;
}

interface TuyaFrame {
  seqno: number;
  cmd: number;
  retcode: number;
  payload: Buffer;
}

if (import.meta.main) {
  void run();
}

function getConfig(ipOverride?: string): DeviceConfig {
  const ip = ipOverride?.trim() || env.FANCYLEDS_IP.trim();
  const keyStr = env.FANCYLEDS_LOCAL_KEY?.trim();
  if (!keyStr) {
    throw new Error(
      "Missing FANCYLEDS_LOCAL_KEY in ~/code/scripts/.env.local. Store it via env-manager before running fancyleds.",
    );
  }
  const localKey = Buffer.from(keyStr, "utf8");
  if (localKey.length !== 16) {
    throw new Error(
      `FANCYLEDS_LOCAL_KEY must be 16 ASCII bytes (got ${localKey.length}). Check ~/code/scripts/.env.local.`,
    );
  }
  return { ip, localKey };
}

function pack6699(seqno: number, cmd: number, payload: Buffer, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const msgLen = iv.length + payload.length + 16;
  const header = Buffer.alloc(18);
  header.writeUInt32BE(PREFIX_6699, 0);
  header.writeUInt16BE(0, 4);
  header.writeUInt32BE(seqno, 6);
  header.writeUInt32BE(cmd, 10);
  header.writeUInt32BE(msgLen, 14);

  const aad = header.subarray(4, 18);
  const cipher = crypto.createCipheriv("aes-128-gcm", key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32BE(SUFFIX_6699, 0);

  return Buffer.concat([header, iv, encrypted, tag, suffix]);
}

function tryUnpack6699(buf: Buffer, key: Buffer): { frame: TuyaFrame; consumed: number } | null {
  const start = buf.indexOf(Buffer.from([0x00, 0x00, 0x66, 0x99]));
  if (start === -1 || buf.length - start < 18) return null;
  const payloadLen = buf.readUInt32BE(start + 14);
  const totalLen = 18 + payloadLen + 4;
  if (buf.length - start < totalLen) return null;

  const suffix = buf.readUInt32BE(start + totalLen - 4);
  if (suffix !== SUFFIX_6699) {
    throw new Error(`Invalid Tuya 3.5 suffix: 0x${suffix.toString(16)}`);
  }

  const aad = buf.subarray(start + 4, start + 18);
  const seqno = buf.readUInt32BE(start + 6);
  const cmd = buf.readUInt32BE(start + 10);
  const iv = buf.subarray(start + 18, start + 30);
  const ctAndTag = buf.subarray(start + 30, start + totalLen - 4);
  const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
  const tag = ctAndTag.subarray(ctAndTag.length - 16);

  const decipher = crypto.createDecipheriv("aes-128-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const raw = Buffer.concat([decipher.update(ct), decipher.final()]);
  const retcode = raw.length >= 4 ? raw.readUInt32BE(0) : 0;
  const payload = raw.length >= 4 ? raw.subarray(4) : Buffer.alloc(0);

  return { frame: { seqno, cmd, retcode, payload }, consumed: start + totalLen };
}

class Tuya35Client {
  private socket: net.Socket;
  private rxBuf = Buffer.alloc(0);
  private waiters: Array<{
    resolve: (frame: TuyaFrame) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private seqno = 1;
  private sessionKey: Buffer;
  private closed = false;

  private constructor(
    socket: net.Socket,
    private readonly realKey: Buffer,
  ) {
    this.socket = socket;
    this.sessionKey = realKey;

    socket.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.rxBuf = Buffer.concat([this.rxBuf, buf]);
      this.drain();
    });
    socket.on("error", (err) => this.rejectAll(err));
    socket.on("close", () => {
      this.closed = true;
      this.rejectAll(new Error("Connection closed by Fancy Sync Box."));
    });
  }

  static async connect(config: DeviceConfig, timeoutMs = 4000): Promise<Tuya35Client> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection({ host: config.ip, port: 6668 });
      const timer = setTimeout(() => {
        s.destroy();
        reject(
          new Error(
            `Timed out connecting to Fancy Sync Box at ${config.ip}:6668. Check power/Wi-Fi or run "fancyleds discover".`,
          ),
        );
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", (err) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Failed to connect to Fancy Sync Box at ${config.ip}:6668 (${err.message}). Run "fancyleds discover" if its IP changed.`,
          ),
        );
      });
    });

    const client = new Tuya35Client(socket, config.localKey);
    try {
      await client.negotiateSession();
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      let unpacked: { frame: TuyaFrame; consumed: number } | null;
      try {
        unpacked = tryUnpack6699(this.rxBuf, this.sessionKey);
      } catch (err) {
        this.rejectAll(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!unpacked) return;
      this.rxBuf = this.rxBuf.subarray(unpacked.consumed);
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(unpacked.frame);
    }
  }

  private rejectAll(err: Error): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private nextFrame(timeoutMs = 3000): Promise<TuyaFrame> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("Connection is closed."));
        return;
      }
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error("Timed out waiting for response from Fancy Sync Box."));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
      this.drain();
    });
  }

  private send(cmd: number, payload: Buffer, includeVersionHeader: boolean): void {
    const body = includeVersionHeader ? Buffer.concat([VERSION_35_HEADER, payload]) : payload;
    const pkt = pack6699(this.seqno++, cmd, body, this.sessionKey);
    this.socket.write(pkt);
  }

  private async negotiateSession(): Promise<void> {
    const localNonce = crypto.randomBytes(16);
    this.send(CMD_SESS_KEY_NEG_START, localNonce, false);

    const resp = await this.nextFrame(3000);
    if (resp.cmd !== CMD_SESS_KEY_NEG_RESP || resp.payload.length < 48) {
      throw new Error(
        `Tuya 3.5 handshake failed (cmd=0x${resp.cmd.toString(16)}, len=${resp.payload.length}). Verify FANCYLEDS_LOCAL_KEY.`,
      );
    }

    const remoteNonce = resp.payload.subarray(0, 16);
    const receivedHmac = resp.payload.subarray(16, 48);
    const expectedHmac = crypto.createHmac("sha256", this.realKey).update(localNonce).digest();
    if (!crypto.timingSafeEqual(receivedHmac, expectedHmac)) {
      throw new Error("Tuya 3.5 handshake HMAC mismatch. Verify FANCYLEDS_LOCAL_KEY.");
    }

    const replyHmac = crypto.createHmac("sha256", this.realKey).update(remoteNonce).digest();
    this.send(CMD_SESS_KEY_NEG_FINISH, replyHmac, false);

    const xorNonce = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      xorNonce[i] = localNonce[i]! ^ remoteNonce[i]!;
    }
    const cipher = crypto.createCipheriv("aes-128-gcm", this.realKey, localNonce.subarray(0, 12));
    this.sessionKey = Buffer.concat([cipher.update(xorNonce), cipher.final()]);
  }

  async status(): Promise<DpsMap> {
    this.send(CMD_DP_QUERY_NEW, Buffer.from("{}"), false);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const frame = await this.nextFrame(Math.max(200, deadline - Date.now()));
      if (frame.cmd === CMD_DP_QUERY_NEW) {
        return extractDps(frame.payload);
      }
    }
    throw new Error("Timed out waiting for status reply from Fancy Sync Box.");
  }

  async setDps(dps: DpsMap): Promise<DpsMap> {
    const body = JSON.stringify({
      protocol: 5,
      t: Math.floor(Date.now() / 1000),
      data: { dps },
    });
    this.send(CMD_CONTROL_NEW, Buffer.from(body, "utf8"), true);
    await this.nextFrame(3000);
    return this.status();
  }

  close(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

function parseJsonPayload(payload: Buffer): Record<string, unknown> {
  const start = payload.indexOf("{");
  if (start === -1) return {};
  return JSON.parse(payload.subarray(start).toString("utf8")) as Record<string, unknown>;
}

function extractDps(payload: Buffer): DpsMap {
  const json = parseJsonPayload(payload);
  if (json.dps && typeof json.dps === "object") {
    return json.dps as DpsMap;
  }
  const data = json.data as Record<string, unknown> | undefined;
  if (data?.dps && typeof data.dps === "object") {
    return data.dps as DpsMap;
  }
  return {};
}

async function withDevice<T>(
  ipOverride: string | undefined,
  fn: (client: Tuya35Client) => Promise<T>,
): Promise<T> {
  const client = await Tuya35Client.connect(getConfig(ipOverride));
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

function hexToTuyaHsv(hexInput: string, brightnessPct?: number): string {
  const clean = hexInput.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color "${hexInput}". Use 6-digit hex like "#ff6600" or "ff6600".`);
  }
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;

  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  const s = max === 0 ? 0 : d / max;
  const v = brightnessPct !== undefined ? clampPct(brightnessPct) / 100 : max;

  const hHex = Math.round(h).toString(16).toUpperCase().padStart(4, "0");
  const sHex = Math.round(s * 1000)
    .toString(16)
    .toUpperCase()
    .padStart(4, "0");
  const vHex = Math.round(v * 1000)
    .toString(16)
    .toUpperCase()
    .padStart(4, "0");
  return `${hHex}${sHex}${vHex}`;
}

function clampPct(pct: number): number {
  if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
    throw new Error(`Percentage must be between 1 and 100 (got ${pct}).`);
  }
  return Math.round(pct);
}

function decodeHsvHex(hex: unknown): string | undefined {
  if (typeof hex !== "string" || hex.length !== 12) return undefined;
  const h = Number.parseInt(hex.slice(0, 4), 16);
  const s = Math.round(Number.parseInt(hex.slice(4, 8), 16) / 10);
  const v = Math.round(Number.parseInt(hex.slice(8, 12), 16) / 10);
  return `hsv(${h}deg, ${s}%, ${v}%)`;
}

function formatStatus(dps: DpsMap): Record<string, unknown> {
  const modeHex = typeof dps["25"] === "string" ? dps["25"].toUpperCase() : undefined;
  const brightRaw = typeof dps["22"] === "number" ? dps["22"] : undefined;
  const diffRaw = typeof dps["108"] === "number" ? dps["108"] : undefined;
  const hdmiRaw = typeof dps["105"] === "number" ? dps["105"] : undefined;
  const sideRaw = typeof dps["101"] === "number" ? dps["101"] : undefined;
  const hdrRaw = typeof dps["113"] === "number" ? dps["113"] : undefined;

  return {
    power: dps["20"] === true ? "on" : dps["20"] === false ? "off" : dps["20"],
    brightness: brightRaw !== undefined ? `${Math.round(brightRaw / 10)}%` : undefined,
    mode: modeHex ? (MODE_LABELS[modeHex] ?? modeHex) : undefined,
    hdmi: hdmiRaw !== undefined ? `HDMI ${hdmiRaw + 1}` : undefined,
    diffusion: diffRaw !== undefined ? `${Math.round(diffRaw / 10)}%` : undefined,
    saturation: dps["115"],
    orientation: sideRaw === 0 ? "left" : sideRaw === 1 ? "right" : sideRaw,
    color: decodeHsvHex(dps["24"]),
    hdmiEnable: dps["107"],
    sceneModeCec: dps["109"],
    hdrLevel: hdrRaw !== undefined ? `${Math.round(hdrRaw / 10)}%` : undefined,
  };
}

async function applyDps(
  ip: string | undefined,
  dps: DpsMap,
  dryRun: boolean,
  asJson: boolean,
): Promise<void> {
  if (dryRun) {
    const current = await withDevice(ip, (c) => c.status());
    console.log(
      JSON.stringify({ dryRun: true, current: formatStatus(current), wouldWrite: dps }, null, 2),
    );
    return;
  }
  const updated = await withDevice(ip, (c) => c.setDps(dps));
  if (asJson) {
    console.log(JSON.stringify({ summary: formatStatus(updated), dps: updated }, null, 2));
    return;
  }
  console.log(formatStatus(updated));
}

function localIpv4(): string {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return "127.0.0.1";
}

async function discoverDevices(timeoutMs = 3500): Promise<Array<Record<string, unknown>>> {
  const found = new Map<string, Record<string, unknown>>();
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const myIp = localIpv4();

  await new Promise<void>((resolve, reject) => {
    sock.once("error", reject);
    sock.on("message", (msg, rinfo) => {
      if (rinfo.address === myIp) return;
      if (msg.length < 38 || msg.readUInt32BE(0) !== PREFIX_6699) return;
      try {
        const aad = msg.subarray(4, 18);
        const iv = msg.subarray(18, 30);
        const ctAndTag = msg.subarray(30, msg.length - 4);
        const ct = ctAndTag.subarray(0, ctAndTag.length - 16);
        const tag = ctAndTag.subarray(ctAndTag.length - 16);
        const decipher = crypto.createDecipheriv("aes-128-gcm", UDP_DISCOVERY_KEY, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
        const parsed = parseJsonPayload(pt);
        if (parsed.gwId) {
          found.set(String(parsed.gwId), { ip: rinfo.address, ...parsed });
        }
      } catch {
        // Ignore non-Tuya or malformed UDP frames.
      }
    });

    sock.bind(7000, () => {
      sock.setBroadcast(true);
      const probe = pack6699(
        1,
        0x25,
        Buffer.from(JSON.stringify({ from: "app", ip: myIp })),
        UDP_DISCOVERY_KEY,
      );
      sock.send(probe, 7000, "255.255.255.255");
      if (env.FANCYLEDS_IP) {
        sock.send(probe, 7000, env.FANCYLEDS_IP);
      }
      setTimeout(() => {
        sock.close();
        resolve();
      }, timeoutMs);
    });
  });

  return [...found.values()];
}

async function run(): Promise<void> {
  await createScript("fancyleds")
    .usage("$0 <command> [options]")
    .option("ip", {
      type: "string",
      describe: "Override Sync Box LAN IP (defaults to FANCYLEDS_IP).",
    })
    .option("json", {
      type: "boolean",
      default: false,
      describe: "Print raw JSON output.",
    })
    .command(
      "status",
      "Read live Sync Box state over local LAN (no internet needed).",
      (cmd) => cmd,
      async (argv) => {
        const dps = await withDevice(argv.ip, (c) => c.status());
        if (argv.json) {
          console.log(JSON.stringify({ summary: formatStatus(dps), dps }, null, 2));
        } else {
          console.log(formatStatus(dps));
        }
      },
    )
    .command(
      "on",
      "Turn Sync Box LEDs on.",
      (cmd) => cmd.option("dry-run", { type: "boolean", default: false }),
      async (argv) => applyDps(argv.ip, { "20": true }, argv.dryRun, argv.json),
    )
    .command(
      "off",
      "Turn Sync Box LEDs off.",
      (cmd) => cmd.option("dry-run", { type: "boolean", default: false }),
      async (argv) => applyDps(argv.ip, { "20": false }, argv.dryRun, argv.json),
    )
    .command(
      "toggle",
      "Toggle Sync Box LEDs power.",
      (cmd) => cmd.option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        const current = await withDevice(argv.ip, (c) => c.status());
        const next = current["20"] !== true;
        await applyDps(argv.ip, { "20": next }, argv.dryRun, argv.json);
      },
    )
    .command(
      "brightness <percent>",
      "Set LED brightness (1-100%).",
      (cmd) =>
        cmd
          .positional("percent", { type: "number", demandOption: true })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        const pct = clampPct(argv.percent);
        await applyDps(argv.ip, { "20": true, "22": pct * 10 }, argv.dryRun, argv.json);
      },
    )
    .command(
      "sync [speed]",
      "Switch to HDMI Sync mode (low, medium, high) and optionally tune diffusion/saturation.",
      (cmd) =>
        cmd
          .positional("speed", {
            type: "string",
            choices: ["low", "medium", "high"] as const,
            default: "medium",
          })
          .option("diffusion", {
            type: "number",
            describe: "Degree of diffusion (1-100%).",
          })
          .option("saturation", {
            type: "string",
            choices: SATURATION_VALUES,
            describe: "Color saturation preset.",
          })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        const speed = argv.speed as keyof typeof SYNC_MODES;
        const dps: DpsMap = { "20": true, "25": SYNC_MODES[speed] };
        if (argv.diffusion !== undefined) {
          dps["108"] = clampPct(argv.diffusion) * 10;
        }
        if (argv.saturation !== undefined) {
          dps["115"] = argv.saturation;
        }
        await applyDps(argv.ip, dps, argv.dryRun, argv.json);
      },
    )
    .command(
      "scene <name>",
      "Switch to a built-in lighting or music scene.",
      (cmd) =>
        cmd
          .positional("name", {
            type: "string",
            choices: Object.keys(SCENES),
            demandOption: true,
          })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        const sceneHex = SCENES[argv.name as keyof typeof SCENES];
        await applyDps(argv.ip, { "20": true, "25": sceneHex }, argv.dryRun, argv.json);
      },
    )
    .command(
      "color <hex>",
      "Set a solid static color (6-digit hex, e.g. #ff6600).",
      (cmd) =>
        cmd
          .positional("hex", { type: "string", demandOption: true })
          .option("brightness", {
            type: "number",
            describe: "Optional brightness percentage (1-100).",
          })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        const hsv = hexToTuyaHsv(argv.hex, argv.brightness);
        const dps: DpsMap = { "20": true, "25": SCENES.color, "24": hsv };
        if (argv.brightness !== undefined) {
          dps["22"] = clampPct(argv.brightness) * 10;
        }
        await applyDps(argv.ip, dps, argv.dryRun, argv.json);
      },
    )
    .command(
      "hdmi <port>",
      "Select active HDMI input (1, 2, or 3).",
      (cmd) =>
        cmd
          .positional("port", { type: "number", choices: [1, 2, 3], demandOption: true })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        await applyDps(argv.ip, { "105": argv.port - 1 }, argv.dryRun, argv.json);
      },
    )
    .command(
      "orientation <side>",
      "Set LED strip start corner orientation looking at the back of the TV (left or right).",
      (cmd) =>
        cmd
          .positional("side", {
            type: "string",
            choices: ["left", "right"] as const,
            demandOption: true,
          })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        const side = argv.side as keyof typeof ORIENTATIONS;
        await applyDps(argv.ip, { "101": ORIENTATIONS[side] }, argv.dryRun, argv.json);
      },
    )
    .command(
      "set",
      "Set a raw Tuya DP directly (escape hatch).",
      (cmd) =>
        cmd
          .option("dp", {
            type: "string",
            demandOption: true,
            describe: "Numeric DP id (e.g. 108).",
          })
          .option("value", {
            type: "string",
            demandOption: true,
            describe: "JSON-encoded DP value (e.g. true, 500, '\"middle\"').",
          })
          .option("dry-run", { type: "boolean", default: false }),
      async (argv) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(argv.value);
        } catch {
          parsed = argv.value;
        }
        await applyDps(argv.ip, { [argv.dp]: parsed }, argv.dryRun, argv.json);
      },
    )
    .command(
      "discover",
      "Discover Tuya 3.5 Sync Boxes on the local LAN via UDP 7000.",
      (cmd) => cmd,
      async () => {
        const devices = await discoverDevices();
        console.log(JSON.stringify(devices, null, 2));
      },
    )
    .demandCommand(1, "Specify a subcommand (run --help to list all commands).")
    .parseAsync();
}
