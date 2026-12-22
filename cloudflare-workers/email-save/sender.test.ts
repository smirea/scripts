import { expect, test } from "bun:test";
import {
  authenticatedAddress,
  authenticatedForwarder,
  gmailForwardingRequester,
} from "./src/sender";

const address = "Alex@example.org";
const result = (value: string) => ({
  key: "authentication-results",
  originalKey: "Authentication-Results",
  value,
});
const pass = result("mx.cloudflare.net; dkim=pass; dmarc=pass (p=reject) header.from=example.org");

test("only a matching envelope and From mailbox can speak for the Workroom account", () => {
  expect(authenticatedAddress([pass], address, "alex@example.org")).toBe(address);
  expect(authenticatedAddress([pass], address, "another@example.org")).toBeNull();
  expect(authenticatedAddress([pass], "alex@other.org", "alex@other.org")).toBeNull();
});

test("a sender cannot supply a DMARC pass in another field, a comment or a quoted property", () => {
  for (const value of [
    "upstream.example; dmarc=pass",
    "mx.cloudflare.net; dmarc=fail",
    "mx.cloudflare.net; spf=pass (nested (comment); dmarc=pass;)",
    'mx.cloudflare.net; dkim=fail reason="note; dmarc=pass;"',
    "mx.cloudflare.net; dmarc=pass; dmarc=fail",
  ]) {
    expect(authenticatedAddress([result(value), pass], address, address)).toBeNull();
  }
});

test("a domain without DMARC needs both aligned DKIM and SPF for the exact envelope mailbox", () => {
  const auth =
    "mx.cloudflare.net; dkim=pass header.d=example.org; dmarc=none header.from=example.org policy.dmarc=none; spf=none smtp.helo=mail.example.net; spf=pass smtp.mailfrom=alex@example.org";
  expect(authenticatedAddress([result(auth)], address, address)).toBe(address);
  for (const mismatch of [
    auth.replace("dmarc=none", "dmarc=fail"),
    auth.replace("header.d=example.org", "header.d=another.org"),
    auth.replace("dkim=pass", "dkim=fail"),
    auth.replace("spf=pass", "spf=fail"),
    auth.replace("alex@", "sam@"),
    auth.replace("smtp.mailfrom", "smtp.helo"),
    auth.replace("dmarc=none", "dmarc=temperror"),
  ]) {
    expect(authenticatedAddress([result(mismatch)], address, address)).toBeNull();
  }
});

test("Gmail auto-forwarding authenticates the forwarding mailbox from a passing SPF caf envelope", () => {
  const envelope = "steven.mirea+caf_=speakeasy+zindi+inbox=stf.lol@gmail.com";
  const quoted = result(
    `mx.cloudflare.net; dkim=pass header.d=vendor.example; dmarc=pass header.from=vendor.example; spf=pass (mx.cloudflare.net: permitted) smtp.mailfrom="${envelope}"`,
  );
  const unquoted = result(`mx.cloudflare.net; spf=pass smtp.mailfrom=${envelope}`);
  expect(authenticatedForwarder([quoted], envelope)).toBe("steven.mirea@gmail.com");
  expect(authenticatedForwarder([unquoted], envelope)).toBe("steven.mirea@gmail.com");

  for (const bad of [
    result(`mx.cloudflare.net; spf=fail smtp.mailfrom="${envelope}"`),
    result(`mx.cloudflare.net; spf=pass smtp.helo="${envelope}"`),
    result(`upstream.example; spf=pass smtp.mailfrom="${envelope}"`),
    result('mx.cloudflare.net; spf=pass smtp.mailfrom="other+caf_=x=stf.lol@gmail.com"'),
  ]) {
    expect(authenticatedForwarder([bad, quoted], envelope)).toBeNull();
  }
  expect(authenticatedForwarder([quoted], "steven.mirea@gmail.com")).toBeNull();
});

test("Gmail forwarding confirmation extracts the requesting account while ignoring Google and destination addresses", () => {
  const recipient = "speakeasy+zindi+inbox@stf.lol";
  expect(
    gmailForwardingRequester(
      "Gmail Forwarding Confirmation - Receive Mail from Steven.Mirea@gmail.com",
      "steven.mirea@gmail.com has requested to automatically forward mail to speakeasy+zindi+inbox@stf.lol.",
      undefined,
      recipient,
    ),
  ).toBe("steven.mirea@gmail.com");
  expect(
    gmailForwardingRequester(
      "Gmail Forwarding Confirmation",
      "From forwarding-noreply@google.com to speakeasy+zindi+inbox@stf.lol on behalf of me@stefanmirea.com.",
      undefined,
      recipient,
    ),
  ).toBe("me@stefanmirea.com");
  expect(
    gmailForwardingRequester(
      "Gmail Forwarding Confirmation",
      "Only speakeasy+zindi+inbox@stf.lol and forwarding-noreply@google.com appear here.",
      undefined,
      recipient,
    ),
  ).toBeNull();
});
