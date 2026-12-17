import { EmailMessage } from "cloudflare:email";
import PostalMime, { addressParser, type Address, type Email } from "postal-mime";
import { authenticatedAddress } from "./sender";

function addresses(list: Address[] = []): string {
  return list
    .flatMap((item): string[] => {
      if (item.group) return [addresses(item.group)];
      return [item.name ? `${item.name} <${item.address}>` : item.address];
    })
    .join(", ");
}

const unavailable = "Ember could not confirm delivery. Please try again later.";

async function decline(message: ForwardableEmailMessage, email: Email, reason: string) {
  const reference = email.messageId;
  if (
    !reference ||
    !/^<[^<>\s]+>$/.test(reference) ||
    email.headers.some(
      ({ key, value }) =>
        (key === "auto-submitted" && !/^no$/i.test(value)) ||
        key === "list-id" ||
        key === "x-auto-response-suppress",
    )
  )
    return message.setReject(reason.split("\n")[0]!);
  const raw = [
    "From: Ember <chat@stf.lol>",
    "To: " + message.from,
    "Subject: Ember could not post your email",
    "Message-ID: <" + crypto.randomUUID() + "@stf.lol>",
    "In-Reply-To: " + reference,
    "Auto-Submitted: auto-replied",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    reason.replace(/\r?\n/g, "\r\n"),
    "",
  ].join("\r\n");
  try {
    await message.reply(new EmailMessage("chat@stf.lol", message.from, raw));
  } catch {
    message.setReject(reason.split("\n")[0]!);
  }
}

const maxHeadersSize = 65536;

// An oversized or malformed message can still receive a reason if its complete
// headers establish who sent it. Don't decode attachments just to send a reply.
async function readHeaders(raw: ReadableStream<Uint8Array>) {
  const reader = raw.getReader();
  const bytes = new Uint8Array(maxHeadersSize);
  let length = 0;
  while (length < bytes.length) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, bytes.length - length);
    bytes.set(chunk, length);
    const start = length;
    length += chunk.length;
    for (let i = start; i < length; i++) {
      if (
        bytes[i] === 10 &&
        (bytes[i - 1] === 10 || (bytes[i - 1] === 13 && bytes[i - 2] === 10))
      ) {
        return PostalMime.parse(bytes.slice(0, i + 1), { maxHeadersSize });
      }
    }
  }
  return null;
}

export async function deliverChannel(
  message: ForwardableEmailMessage,
  service: Fetcher,
  channel: string,
) {
  const oversized = message.rawSize > 8 * 1024 * 1024;
  const raw = oversized ? null : await new Response(message.raw).arrayBuffer();
  const parsed =
    raw &&
    (await PostalMime.parse(raw, {
      maxNestingDepth: 32,
      maxHeadersSize,
      rfc822Attachments: true,
    }).catch(() => null));
  const email =
    parsed ?? (await readHeaders(raw ? new Response(raw).body! : message.raw).catch(() => null));
  const error = oversized
    ? "Channel email exceeds 8 MiB. Send a smaller message."
    : "Ember could not read this email. Please resend it in plain text.";
  if (!email) return message.setReject(error);
  const from = email.headers.filter((h) => h.key === "from");
  const sender =
    from.length === 1 &&
    addressParser(from[0]!.value).length === 1 &&
    authenticatedAddress(email.headers, email.from?.address, message.from);
  if (!sender)
    return message.setReject(
      "Sender authentication failed. Use matching From and envelope addresses with DMARC, or aligned DKIM and SPF if the domain has no DMARC policy.",
    );
  if (!parsed || !raw) return decline(message, email, error);
  if (!/^[a-z0-9_.-]{1,59}$/.test(channel))
    return decline(message, email, "Use chat+channel-name@stf.lol or the channel ID from its URL.");
  if (
    /^verify-[a-z0-9_-]{32}$/.test(channel) &&
    (email.to?.length !== 1 || email.to[0]?.address?.toLowerCase() !== message.to.toLowerCase())
  )
    return decline(
      message,
      email,
      "Send directly to the verification address in your Ember profile.",
    );
  if (email.attachments.length > 10)
    return decline(
      message,
      email,
      "Send at most 10 attachments per email, including inline images.",
    );

  let reason: string;
  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      email.messageId ? new TextEncoder().encode(email.messageId) : raw,
    );
    const id = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    const data = new FormData();
    data.set(
      "email",
      JSON.stringify({
        sender,
        channel,
        id,
        subject: email.subject?.trim() || "(No subject)",
        to: addresses(email.to),
        cc: addresses(email.cc),
        date: email.date,
        text: email.text,
        html: email.html,
      }),
    );
    for (const [i, file] of email.attachments.entries()) {
      data.append(
        "file",
        new Blob([file.content], { type: file.mimeType }),
        file.filename || `attachment-${i + 1}`,
      );
    }
    const result = await service.fetch("https://ember/inbound", { method: "POST", body: data });
    if (result.status === 204) return;
    reason = result.status === 422 ? await result.text() : unavailable;
  } catch {
    reason = unavailable;
  }
  return decline(message, email, reason);
}
