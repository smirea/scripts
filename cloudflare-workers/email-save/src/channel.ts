import { EmailMessage } from "cloudflare:email";
import PostalMime, { addressParser, type Address, type Email } from "postal-mime";
import { authenticatedAddress, authenticatedForwarder, gmailForwardingRequester } from "./sender";

function addresses(list: Address[] = []): string {
  return list
    .flatMap((item): string[] => {
      if (item.group) return [addresses(item.group)];
      return [item.name ? `${item.name} <${item.address}>` : item.address];
    })
    .join(", ");
}

function formatSender(from: Address | undefined): string | undefined {
  const formatted = addresses(from ? [from] : []).trim();
  if (formatted && formatted.length <= 320) return formatted;
  const fallback = from?.address?.trim().slice(0, 320);
  return fallback || undefined;
}

const unavailable = "SpeakEasy could not confirm delivery. Please try again later.";
const gmailForwardingNotice = "forwarding-noreply@google.com";

async function decline(message: ForwardableEmailMessage, email: Email, reason: string) {
  const reference = email.messageId;
  if (
    !reference ||
    !/^<[^<>\s]+>$/.test(reference) ||
    message.from.toLowerCase() === gmailForwardingNotice ||
    email.headers.some(
      ({ key, value }) =>
        (key === "auto-submitted" && !/^no$/i.test(value)) ||
        key === "list-id" ||
        key === "x-auto-response-suppress",
    )
  )
    return message.setReject(reason.split("\n")[0]!);
  const raw = [
    "From: SpeakEasy <chat@stf.lol>",
    "To: " + message.from,
    "Subject: SpeakEasy could not post your email",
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
  recipient: string,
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
    : "SpeakEasy could not read this email. Please resend it in plain text.";
  if (!email) return message.setReject(error);
  const from = email.headers.filter((h) => h.key === "from");
  const singleFrom =
    from.length === 1 && addressParser(from[0]!.value).length === 1
      ? email.from?.address
      : undefined;
  const direct = authenticatedAddress(email.headers, singleFrom, message.from);
  const isGmailConfirmation = direct?.toLowerCase() === gmailForwardingNotice;

  let sender: string | null = null;
  let originalFrom: string | undefined;
  let confirmForwarding = false;

  if (isGmailConfirmation) {
    if (!parsed || !raw) return message.setReject(error);
    sender = gmailForwardingRequester(email.subject, email.text, email.html, recipient);
    if (!sender) return message.setReject("Could not identify the forwarding Gmail account.");
    originalFrom = formatSender(email.from) ?? direct;
    confirmForwarding = true;
  } else if (direct) {
    sender = direct;
  } else {
    const forwarder = authenticatedForwarder(email.headers, message.from);
    if (forwarder) {
      sender = forwarder;
      originalFrom = formatSender(email.from) ?? forwarder;
    }
  }

  if (!sender)
    return message.setReject(
      "Sender authentication failed. Use matching From and envelope addresses with DMARC, aligned DKIM and SPF if the domain has no DMARC policy, or Gmail auto-forwarding from your SpeakEasy account.",
    );
  if (!parsed || !raw) return decline(message, email, error);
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
        ...(originalFrom && { from: originalFrom }),
        ...(confirmForwarding && { confirmForwarding: true }),
        recipient,
        id,
        subject: email.subject?.trim() || "(No subject)",
        to: addresses(email.to),
        cc: addresses(email.cc),
        date: email.date,
        text: email.text,
        html: email.html,
        contentIds: email.attachments.map((file) => file.contentId),
      }),
    );
    for (const [i, file] of email.attachments.entries()) {
      data.append(
        "file",
        new Blob([file.content], { type: file.mimeType }),
        file.filename || `attachment-${i + 1}`,
      );
    }
    const result = await service.fetch("https://chat/inbound", { method: "POST", body: data });
    if (result.status === 204) return;
    reason = result.status === 422 ? await result.text() : unavailable;
  } catch {
    reason = unavailable;
  }
  return decline(message, email, reason);
}
