import { addMinutes, isValid, parseISO } from "date-fns";

export function formatOffsetDate(
  value: string | null | undefined,
  offset: string | null | undefined,
): string {
  const date = getOffsetAdjustedDate(value, offset);
  if (!date) {
    return "";
  }
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatOffsetTime(
  value: string | null | undefined,
  offset: string | null | undefined,
): string {
  const date = getOffsetAdjustedDate(value, offset);
  if (!date) {
    return "";
  }
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function formatDurationMilliseconds(value: number | null | undefined): string {
  if (!Number.isFinite(value) || (value as number) <= 0) {
    return "";
  }
  const totalMinutes = Math.round((value as number) / 60_000);
  if (totalMinutes <= 0) {
    return "0m";
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return `${minutes}m`;
  }
  if (minutes === 0) {
    return `${hours}h`;
  }
  return `${hours}h ${minutes}m`;
}

function getOffsetAdjustedDate(
  value: string | null | undefined,
  offset: string | null | undefined,
): Date | null {
  const date = parseIsoDate(value);
  const offsetMinutes = parseUtcOffsetMinutes(offset);
  if (!date || offsetMinutes == null) {
    return null;
  }
  return addMinutes(date, offsetMinutes);
}

function parseIsoDate(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const date = parseISO(value);
  return isValid(date) ? date : null;
}

function parseUtcOffsetMinutes(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }
  const sign = match[1] === "+" ? 1 : -1;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  return sign * (hours * 60 + minutes);
}

export type ConciseDateFormat = "iso" | "table" | "csv";

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Local calendar date: `2026-05-01`, `01.05.2026` (csv) or `Fri May 1st` (table). */
export function formatConciseDate(timestamp: number, format: ConciseDateFormat): string {
  const d = new Date(timestamp);
  if (format === "iso") {
    return formatLocalDateKey(d);
  }
  if (format === "csv") {
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
  }
  const weekday = WEEKDAYS_SHORT[d.getDay()] ?? "";
  const month = MONTHS_LONG[d.getMonth()] ?? "";
  const day = formatOrdinal(d.getDate());
  return `${weekday} ${month} ${day}`.trim();
}

export function formatLocalIso(timestamp: number): string {
  const d = new Date(timestamp);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const offsetMinutes = -d.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absoluteOffsetMinutes = Math.abs(offsetMinutes);
  const offset = `${pad2(Math.floor(absoluteOffsetMinutes / 60))}:${pad2(absoluteOffsetMinutes % 60)}`;
  return `${formatLocalDateKey(d)}T${time}${sign}${offset}`;
}

export function formatLocalDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatOrdinal(value: number): string {
  if (!Number.isFinite(value)) {
    return "";
  }
  const abs = Math.abs(Math.trunc(value));
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${abs}th`;
  }
  const mod10 = abs % 10;
  const suffix = mod10 === 1 ? "st" : mod10 === 2 ? "nd" : mod10 === 3 ? "rd" : "th";
  return `${abs}${suffix}`;
}
