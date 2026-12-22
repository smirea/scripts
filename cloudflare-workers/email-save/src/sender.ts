import type { Header } from "postal-mime";

interface AuthEntry {
  method: string;
  result: string;
  props: Map<string, string[]>;
}

const mailboxPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i;
const cafEnvelopePattern = /^([a-z0-9.!#$%&'*/=?^_`{|}~-]+)\+caf_=([^@]+)@([a-z0-9.-]+)$/i;
const emailExtractPattern = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

// Cloudflare prepends its own Authentication-Results. A later field, or text
// inside a comment or quoted property, can come from the sender.
function splitFields(value: string): string[] | null {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  let depth = 0;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      escaped = false;
      if (quoted) field += `\\${ch}`;
      continue;
    }
    if ((quoted || depth) && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!depth && ch === '"') {
      quoted = !quoted;
      field += '"';
      continue;
    }
    if (quoted) {
      field += ch;
      continue;
    }
    if (ch === "(") {
      depth++;
      field += " ";
      continue;
    }
    if (ch === ")") {
      if (!depth) return null;
      depth--;
      continue;
    }
    if (depth) continue;
    if (ch === ";") {
      fields.push(field.trim());
      field = "";
    } else field += ch;
  }
  if (quoted || depth || escaped) return null;
  fields.push(field.trim());
  return fields;
}

function parseEntry(field: string): AuthEntry | null {
  let i = 0;
  const skipWs = () => {
    while (i < field.length && /\s/.test(field[i]!)) i++;
  };
  const readWord = (stop: RegExp) => {
    const start = i;
    while (i < field.length && !stop.test(field[i]!)) i++;
    return field.slice(start, i);
  };
  skipWs();
  const method = readWord(/[\s=]/).toLowerCase();
  skipWs();
  if (!method || field[i] !== "=") return null;
  i++;
  skipWs();
  const result = readWord(/\s/).toLowerCase();
  if (!result) return null;
  const props = new Map<string, string[]>();
  while (i < field.length) {
    skipWs();
    if (i >= field.length) break;
    const key = readWord(/[\s=]/).toLowerCase();
    skipWs();
    if (!key || field[i] !== "=") return null;
    i++;
    skipWs();
    let val = "";
    if (field[i] === '"') {
      i++;
      while (i < field.length && field[i] !== '"') {
        if (field[i] === "\\" && i + 1 < field.length) i++;
        val += field[i++];
      }
      if (field[i] !== '"') return null;
      i++;
    } else {
      val = readWord(/\s/);
    }
    const list = props.get(key) ?? [];
    list.push(val);
    props.set(key, list);
  }
  return { method, result, props };
}

function onlyProp(entry: AuthEntry, key: string): string | undefined {
  const values = entry.props.get(key);
  return values?.length === 1 ? values[0] : undefined;
}

function cloudflareAuthEntries(headers: Header[]): AuthEntry[] | null {
  const auth = headers.find(({ key }) => key === "authentication-results");
  if (!auth) return null;
  const fields = splitFields(auth.value);
  if (!fields || fields[0]?.toLowerCase() !== "mx.cloudflare.net") return null;
  const entries: AuthEntry[] = [];
  for (const field of fields.slice(1)) {
    if (!field) continue;
    const parsed = parseEntry(field);
    if (!parsed) return null;
    entries.push(parsed);
  }
  return entries;
}

export function authenticatedAddress(
  headers: Header[],
  from: string | undefined,
  envelope: string,
) {
  if (!from || !mailboxPattern.test(envelope) || from.toLowerCase() !== envelope.toLowerCase())
    return null;
  const entries = cloudflareAuthEntries(headers);
  if (!entries) return null;
  const dmarc = entries.filter((entry) => entry.method === "dmarc");
  if (dmarc.length !== 1) return null;
  const domain = from.toLowerCase().split("@")[1]!;
  const reported = onlyProp(dmarc[0]!, "header.from")?.toLowerCase();
  if (reported && reported !== domain) return null;
  if (dmarc[0]!.result === "pass") return from;
  if (dmarc[0]!.result !== "none" || reported !== domain) return null;

  // Without a published policy require both identities. An SPF pass for HELO
  // or a signature from a forwarding service doesn't authenticate this sender.
  const signed = entries.some(
    (entry) =>
      entry.method === "dkim" &&
      entry.result === "pass" &&
      onlyProp(entry, "header.d")?.toLowerCase() === domain,
  );
  const mailed = entries.some(
    (entry) =>
      entry.method === "spf" &&
      entry.result === "pass" &&
      onlyProp(entry, "smtp.mailfrom")?.toLowerCase() === envelope.toLowerCase(),
  );
  return signed && mailed ? from : null;
}

// Gmail auto-forwarding rewrites the SMTP envelope sender to <local>+caf_=<target>@<domain>
// while preserving the original third-party From header. Cloudflare verifies SPF against the
// rewritten envelope, proving the forwarding domain's servers sent it for that mailbox.
export function authenticatedForwarder(headers: Header[], envelope: string) {
  if (!mailboxPattern.test(envelope)) return null;
  const match = cafEnvelopePattern.exec(envelope);
  if (!match) return null;
  const entries = cloudflareAuthEntries(headers);
  if (!entries) return null;
  const mailed = entries.some(
    (entry) =>
      entry.method === "spf" &&
      entry.result === "pass" &&
      onlyProp(entry, "smtp.mailfrom")?.toLowerCase() === envelope.toLowerCase(),
  );
  return mailed ? `${match[1]}@${match[3]}`.toLowerCase() : null;
}

export function gmailForwardingRequester(
  subject: string | undefined,
  text: string | undefined,
  html: string | undefined,
  recipient: string,
) {
  const skip = new Set([recipient.toLowerCase(), "forwarding-noreply@google.com"]);
  const sources = [subject, text, html?.replace(/<[^>]*>/g, " ")];
  for (const source of sources) {
    if (!source) continue;
    for (const [candidate] of source.matchAll(emailExtractPattern)) {
      const normalized = candidate.toLowerCase();
      if (!skip.has(normalized)) return normalized;
    }
  }
  return null;
}
