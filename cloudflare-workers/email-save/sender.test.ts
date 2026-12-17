import { expect, test } from "bun:test";
import { authenticatedAddress } from "./src/sender";

const address = "Alex@example.org";
const result = (value: string) => ({
  key: "authentication-results",
  originalKey: "Authentication-Results",
  value,
});
const pass = result("mx.cloudflare.net; dkim=pass; dmarc=pass (p=reject) header.from=example.org");

test("only a matching envelope and From mailbox can speak for the Ember account", () => {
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
