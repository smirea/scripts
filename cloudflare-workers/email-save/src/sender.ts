import type { Header } from "postal-mime";

// Cloudflare prepends its own Authentication-Results. A later field, or text
// inside a comment or quoted property, can come from the sender.
function results(value: string) {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  let depth = 0;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      escaped = false;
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
    if (quoted) continue;
    if (ch === "(") {
      depth++;
      field += " ";
      continue;
    }
    if (ch === ")") {
      if (!depth) return [];
      depth--;
      continue;
    }
    if (depth) continue;
    if (ch === ";") {
      fields.push(field.trim());
      field = "";
    } else field += ch;
  }
  return quoted || depth ? [] : [...fields, field.trim()];
}

export function authenticatedAddress(
  headers: Header[],
  from: string | undefined,
  envelope: string,
) {
  if (
    !from ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/i.test(envelope) ||
    from.toLowerCase() !== envelope.toLowerCase()
  )
    return null;
  const auth = headers.find(({ key }) => key === "authentication-results");
  if (!auth) return null;
  const [server, ...fields] = results(auth.value);
  const dmarc = fields.filter((field) => /^dmarc\s*=/i.test(field));
  if (
    server?.toLowerCase() !== "mx.cloudflare.net" ||
    dmarc.length !== 1 ||
    !/^dmarc\s*=\s*pass(?:\s|$)/i.test(dmarc[0]!)
  )
    return null;
  const domain = /\bheader\.from\s*=\s*(\S+)/i.exec(dmarc[0]!)?.[1];
  if (domain && domain.toLowerCase() !== from.split("@")[1]?.toLowerCase()) return null;
  return from;
}
