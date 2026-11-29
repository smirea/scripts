import { expect, test } from "bun:test";

import { sudoListingAllows } from "./steps";

const listing = (...entries: string[]) => `Matching Defaults entries for stefan on mac:
    env_reset, env_keep+=BLOCKSIZE

User stefan may run the following commands on mac:
${entries.map((entry) => `    ${entry}`).join("\n")}
`;

const mas = ["/opt/homebrew/bin/mas", "upgrade"];

test("sudo counts a command as passwordless only when a NOPASSWD root entry names it or ALL, not when another NOPASSWD entry exists", () => {
  const adminWithTailscaleRule = listing(
    "(ALL) ALL",
    "(root) NOPASSWD: /bin/launchctl kickstart -k system/homebrew.mxcl.tailscale",
  );
  expect(sudoListingAllows(adminWithTailscaleRule, mas)).toBe(false);
  expect(sudoListingAllows(adminWithTailscaleRule, "anything")).toBe(false);
  expect(
    sudoListingAllows(adminWithTailscaleRule, [
      "/bin/launchctl",
      "kickstart",
      "-k",
      "system/homebrew.mxcl.tailscale",
    ]),
  ).toBe(true);

  expect(sudoListingAllows(listing("(root) NOPASSWD: /opt/homebrew/bin/mas upgrade"), mas)).toBe(
    true,
  );
  expect(
    sudoListingAllows(listing("(root) NOPASSWD: /opt/homebrew/bin/mas upgrade"), [
      "/opt/homebrew/bin/mas",
      "uninstall",
    ]),
  ).toBe(false);
  expect(sudoListingAllows(listing("(root) NOPASSWD: /opt/homebrew/bin/mas"), mas)).toBe(true);
  expect(
    sudoListingAllows(
      listing("(root) NOPASSWD: /usr/bin/true, PASSWD: /opt/homebrew/bin/mas upgrade"),
      mas,
    ),
  ).toBe(false);
  expect(sudoListingAllows(listing("(nobody) NOPASSWD: /opt/homebrew/bin/mas upgrade"), mas)).toBe(
    false,
  );
  expect(sudoListingAllows(listing("(ALL : ALL) NOPASSWD: ALL"), "anything")).toBe(true);
});
