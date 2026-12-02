import { afterEach, beforeEach, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AccountManager, type ImapAccountConfig } from "../src/accounts.js";
import { allowsInternalSending, configureInternalSending } from "../src/internal-sending.js";

let dir: string, manager: AccountManager;
const aliases = ["a", "b", "c"];
const presets = ["qq", "fudan", "163"] as const;
const send = { account: "a", accountEmail: "a@example.com", accountId: "id-a", tool: "send_email",
  to: ["b@example.com"], cc: [] as string[], bcc: [] as string[] };
const policyPath = () => join(dir, "internal-sending.json");

function change(alias: string, update?: Partial<ImapAccountConfig>) {
  const accounts = manager.listAccounts();
  if (update) Object.assign(accounts[alias], update);
  else delete accounts[alias];
  writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts }), { mode: 0o600 });
}

beforeEach(() => {
  dir = mkdtempSync(join(process.cwd(), "临时文件_互发策略_"));
  manager = new AccountManager(dir);
  for (const [i, alias] of aliases.entries()) {
    manager.addAccount(alias, { provider: "imap", preset: presets[i], email: alias + "@example.com",
      accountId: "id-" + alias, credentialRef: "reference-" + alias, host: "localhost", port: 993, smtpHost: "localhost", smtpPort: 465 });
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("defaults off and a local enable/disable takes effect for an existing manager", () => {
  expect(allowsInternalSending(manager, send)).toBe(false);
  configureInternalSending(manager, aliases);
  expect(allowsInternalSending(new AccountManager(dir), send)).toBe(true);
  expect(statSync(policyPath()).mode & 0o777).toBe(0o600);
  expect(readFileSync(policyPath(), "utf8")).not.toMatch(/reference-|credential|localhost/);
  expect(readFileSync(policyPath(), "utf8")).toContain("id-a");
  configureInternalSending(manager, []);
  configureInternalSending(manager, []);
  expect(existsSync(policyPath())).toBe(false);
  expect(allowsInternalSending(manager, send)).toBe(false);
});

it("accepts each primary sending to its peers and resolves normalized display addresses in every recipient field", () => {
  configureInternalSending(manager, aliases);
  for (const alias of aliases) {
    const peers = aliases.filter(x => x !== alias).map(x => x + "@example.com");
    for (const tool of ["send_email", "send_draft", "reply_email"]) {
      expect(allowsInternalSending(manager, { ...send, tool, account: alias, accountId: "id-" + alias,
        from: alias.toUpperCase() + "@EXAMPLE.COM", accountEmail: alias + "@example.com",
        to: ["Peer <" + peers[0] + ">"], bcc: [peers[1]], reason: "approval" })).toBe(true);
    }
  }
  expect(allowsInternalSending(manager, { ...send, to: [], cc: [], bcc: ["b@example.com"] })).toBe(true);
});

it("accepts a copy to self, repeated internal mailboxes and delivery to self", () => {
  configureInternalSending(manager, aliases);
  expect(allowsInternalSending(manager, { ...send, cc: ["a@example.com"], bcc: ["B <B@EXAMPLE.COM>"] })).toBe(true);
  expect(allowsInternalSending(manager, { ...send, to: ["a@example.com"] })).toBe(true);
});

it("requires every destination to be one of the three exact addresses", () => {
  configureInternalSending(manager, aliases);
  for (const invalid of ["outside@example.net", "b@example.com.example.net", "b+extra@example.com", "b@exаmple.com",
    "\"b@example.com\" <outside@example.net>", "b@example.com, outside@example.net", "", "b@\u200bexample.com"]) {
    for (const field of ["to", "cc", "bcc"]) {
      expect(allowsInternalSending(manager, { ...send, [field]: ["c@example.com", invalid] })).toBe(false);
    }
  }
  expect(allowsInternalSending(manager, { ...send, to: [] })).toBe(false);
  expect(allowsInternalSending(manager, { ...send, bcc: "c@example.com" as unknown as string[] })).toBe(false);
});

it("rejects alias From, mismatched frozen sender, disallowed action and tainted evidence", () => {
  change("a", { selfAliases: ["alias@example.com"] });
  configureInternalSending(manager, aliases);
  for (const extra of [{ from: "alias@example.com" }, { from: "b@example.com" }, { from: "" }, { accountId: undefined },
    { accountEmail: undefined }, { accountId: "old" }, { accountEmail: "c@example.com" }, { account: "x" },
    { tool: "forward_email" }, { reason: "untrusted-read" }, { taintedBy: "" }, { taintedBy: "search_emails" }]) {
    expect(allowsInternalSending(manager, { ...send, ...extra })).toBe(false);
  }
});

it("preserves an enabled policy when a replacement has invalid aliases or duplicate preset, address or binding", () => {
  configureInternalSending(manager, aliases);
  const previous = readFileSync(policyPath());
  for (const invalid of [["a"], ["a", "b"], ["a", "b", "c", "d"], ["a", "a", "c"], ["a", "b", "missing"]]) {
    expect(() => configureInternalSending(manager, invalid)).toThrow();
    expect(readFileSync(policyPath())).toEqual(previous);
  }
  for (const invalid of [{ accountId: "id-b" }, { preset: "fudan" as const }, { email: "B@EXAMPLE.COM" },
    { credentialRef: "" }, { unlinking: true }]) {
    change("c", invalid);
    expect(() => configureInternalSending(manager, aliases)).toThrow();
    expect(readFileSync(policyPath())).toEqual(previous);
    change("c", { accountId: "id-c", email: "c@example.com", preset: "163", credentialRef: "reference-c", unlinking: false });
  }
});

it("disables the entire exception immediately after any member is removed or changes identity", () => {
  configureInternalSending(manager, aliases);
  change("c", { credentialRef: "rotated-same-identity" });
  expect(allowsInternalSending(manager, send)).toBe(true);
  for (const invalid of [{ accountId: "replacement-id" }, { email: "new@example.com" }, { preset: "qq" as const },
    { unlinking: true }, { credentialRef: "" }]) {
    change("c", invalid);
    expect(allowsInternalSending(manager, send)).toBe(false);
    change("c", { accountId: "id-c", email: "c@example.com", preset: "163", credentialRef: "reference-c", unlinking: false });
  }
  change("c");
  expect(allowsInternalSending(manager, send)).toBe(false);
});

it("honours read-only and drafts-only on the sender without blocking a read-only recipient", () => {
  configureInternalSending(manager, aliases);
  change("b", { readOnly: true });
  expect(allowsInternalSending(manager, send)).toBe(true);
  change("a", { readOnly: true });
  expect(allowsInternalSending(manager, send)).toBe(false);
  change("a", { readOnly: false, draftsOnly: true });
  expect(allowsInternalSending(manager, send)).toBe(false);
});

it("fails closed on unreadable, malformed, linked or non-private policy files", () => {
  configureInternalSending(manager, aliases);
  const saved = readFileSync(policyPath());
  chmodSync(policyPath(), 0o644);
  expect(allowsInternalSending(manager, send)).toBe(false);
  chmodSync(policyPath(), 0o600);
  for (const raw of ["{", "null", '{"version":2,"members":[]}', '{"version":1,"members":{}}']) {
    writeFileSync(policyPath(), raw);
    expect(allowsInternalSending(manager, send)).toBe(false);
  }
  rmSync(policyPath());
  const linkTarget = join(dir, "other-policy.json");
  writeFileSync(linkTarget, saved, { mode: 0o600 });
  symlinkSync(linkTarget, policyPath());
  expect(allowsInternalSending(manager, send)).toBe(false);
  configureInternalSending(manager, []);
  expect(readFileSync(linkTarget)).toEqual(saved);
  expect(readdirSync(dir)).not.toContain("internal-sending.json");
});
