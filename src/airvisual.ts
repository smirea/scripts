#!/usr/bin/env bun
import { createScript } from "./utils/createScript";

import { mkdtempSync, readdirSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const keychainSetup = "security add-generic-password -U -a airvisual -s airvisual.lan/airvisual -w";

await createScript("airvisual")
  .usage(
    "$0 [--watch] [--json]\n\nRead the latest indoor sample from the IQAir AirVisual Pro at airvisual.lan on macOS.",
  )
  .option("watch", {
    type: "boolean",
    default: false,
    describe: "Print each new sample until Ctrl-C",
  })
  .option("json", { type: "boolean", default: false, describe: "Print one JSON object per sample" })
  .epilog(
    `On each Mac, save the Samba password from Network → Access Pro data with:\n${keychainSetup}`,
  )
  .command(
    "$0",
    false,
    () => {},
    ({ watch, json }) => run(watch, json),
  )
  .parseAsync();

function mount(dir: string) {
  // Feed the Keychain password to mount_smbfs's terminal prompt so it never appears in argv.
  const script = String.raw`
set timeout 20
log_user 0
if {[catch {exec /usr/bin/security find-generic-password -a airvisual -s airvisual.lan/airvisual -w} password]} {exit 2}
spawn /sbin/mount_smbfs -o ro,soft,nobrowse,nodatacache,nosuid,noexec //airvisual@airvisual.lan/airvisual [lindex $argv 0]
expect {
  -nocase "password*:" {send -- "$password\r"}
  eof {exit [lindex [wait] 3]}
  timeout {exit 1}
}
expect {
  eof {exit [lindex [wait] 3]}
  timeout {exit 1}
}
`;
  const login = Bun.spawnSync(["/usr/bin/expect", "-f", "-", dir], { stdin: Buffer.from(script) });
  if (!login.success) {
    const reason =
      login.exitCode === 2
        ? "Cannot read the AirVisual password from Keychain."
        : "Could not mount airvisual.lan. Check that the monitor and Mac are on the same network.";
    throw new Error(
      `${reason} Save the Samba password from Network → Access Pro data with:\n${keychainSetup}`,
    );
  }
}

function latest(dir: string, zone: string) {
  const name = readdirSync(dir)
    .filter((n) => /^\d{6}_AirVisual_values\.txt$/.test(n))
    .sort()
    .at(-1);
  if (!name) throw new Error("No AirVisual log found. Enable measurements on the Pro and retry.");
  const path = join(dir, name);
  const header = Bun.spawnSync(["/usr/bin/head", "-n", "1", path]);
  const tail = Bun.spawnSync(["/usr/bin/tail", "-n", "3", path]);
  if (!header.success || !tail.success)
    throw new Error(`Cannot read ${name}. Check the monitor's Wi-Fi and retry.`);
  const columns = header.stdout.toString().trim().split(";");
  // The Pro can be midway through appending a sample. Only use newline-terminated rows.
  const row = tail.stdout.toString().split(/\r?\n/).at(-2)?.split(";");
  if (!row || row.length < columns.length)
    throw new Error(`No complete sample in ${name}. Retry after the next measurement.`);
  function field(key: string) {
    const raw = row?.[columns.indexOf(key)]?.trim();
    if (!raw)
      throw new Error(`Missing ${key} in ${name}. Check the log under Network → Access Pro data.`);
    return raw;
  }
  function number(key: string) {
    const value = Number(field(key));
    if (!Number.isFinite(value))
      throw new Error(`Invalid ${key} in ${name}. Retry after the next measurement.`);
    return value;
  }

  // The Pro's numeric Timestamp encodes local wall time as UTC.
  const local = field("Date").replaceAll("/", "-") + "T" + field("Time");
  const time = Temporal.PlainDateTime.from(local).toZonedDateTime(zone);
  return {
    measuredAt: time.toString({ timeZoneName: "never" }),
    co2Ppm: number("CO2(ppm)"),
    pm25UgM3: number("PM2_5(ug/m3)"),
    aqiUS: number("AQI(US)"),
    temperatureC: number("Temperature(C)"),
    temperatureF: number("Temperature(F)"),
    humidityPercent: number("Humidity(%RH)"),
  };
}

async function run(watch: boolean, json: boolean) {
  if (process.platform !== "darwin")
    throw new Error(
      "AirVisual requires macOS. Run airvisual on a Mac connected to the monitor's network.",
    );
  const dir = mkdtempSync(join(tmpdir(), "airvisual-"));
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, cancel);
  let mounted = false;
  try {
    mount(dir);
    mounted = true;
    const { settings } = JSON.parse(
      readFileSync(join(dir, "latest_config_measurements.json"), "utf8"),
    );
    if (!settings?.timezone)
      throw new Error(
        "Missing device time zone. Set the time zone on the AirVisual Pro and retry.",
      );
    let previous: string | undefined;
    while (!stop.signal.aborted) {
      const r = latest(dir, settings.timezone);
      if (r.measuredAt !== previous) {
        console.log(
          json
            ? JSON.stringify(r)
            : `${r.measuredAt}  CO₂ ${r.co2Ppm} ppm  PM2.5 ${r.pm25UgM3} µg/m³  US AQI ${r.aqiUS}  ${r.temperatureF}°F (${r.temperatureC}°C)  RH ${r.humidityPercent}%`,
        );
        previous = r.measuredAt;
      }
      if (!watch) break;
      await sleep(5000, undefined, { signal: stop.signal }).catch((error) => {
        if (!stop.signal.aborted) throw error;
      });
    }
  } finally {
    for (const signal of signals) process.off(signal, cancel);
    if (
      mounted &&
      !Bun.spawnSync(["/sbin/umount", dir]).success &&
      !Bun.spawnSync(["/usr/sbin/diskutil", "unmount", dir]).success
    ) {
      console.error(`Could not disconnect AirVisual. Run diskutil unmount "${dir}".`);
      process.exitCode = 1;
    } else {
      rmdirSync(dir);
    }
  }
}
