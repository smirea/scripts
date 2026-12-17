import { expect, test } from "bun:test";
import { authenticatedAddress } from "./src/sender";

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
