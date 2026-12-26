// Historical file format used only to construct and validate migration fixtures.
import type { AccountManager } from "../src/accounts.js";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Preset } from "../src/auth/presets.js";
import type { PendingSend } from "../src/pending.js";
import { strictAddress } from "../src/providers/headers.js";

type InternalSend = Pick<PendingSend, "account" | "accountId" | "accountEmail" | "from" | "to" | "cc" | "bcc" | "tool" | "taintedBy"> & { reason?: string };
type Member = { alias: string; accountId: string; email: string; preset: Preset };
const fileName = "internal-sending.json";
const tools = new Set(["send_email", "send_draft", "reply_email"]);
const presets = new Set(["qq", "fudan", "163"]);

function currentMembers(manager: AccountManager, aliases: string[]): Member[] {
  const invalid = "Choose three different local bindings: one QQ, one Fudan, and one 163.";
  if (aliases.length !== 3 || new Set(aliases).size !== 3) throw new Error(invalid);
  manager.refresh();
  const members = aliases.map(alias => {
    if (typeof alias !== "string" || !/^[a-zA-Z0-9_-]+$/.test(alias) || Object.hasOwn(Object.prototype, alias)) throw new Error(invalid);
    const config = manager.getAccount(alias);
    if (config.provider !== "imap" || !config.preset || !presets.has(config.preset) || config.unlinking ||
        typeof config.accountId !== "string" || !config.accountId.trim() ||
        typeof config.credentialRef !== "string" || !config.credentialRef.trim()) throw new Error(invalid);
    const email = strictAddress(config.email);
    if (!email || email !== config.email.trim().toLowerCase()) throw new Error(invalid);
    return { alias, accountId: config.accountId, email, preset: config.preset };
  });
  for (const field of ["accountId", "email", "preset"] as const) {
    if (new Set(members.map(member => member[field])).size !== 3) throw new Error(invalid);
  }
  return members;
}

/** The local CLI configures this policy. It contains only non-secret bound identities. */
export function configureInternalSending(manager: AccountManager, aliases: string[]): void {
  if (!Array.isArray(aliases)) throw new Error("Provide account aliases as an array.");
  const path = join(manager.getConfigDir(), fileName);
  if (!aliases.length) {
    rmSync(path, { force: true });
    return;
  }
  const members = currentMembers(manager, aliases);
  const tmp = join(manager.getConfigDir(), ".internal-sending-" + randomUUID());
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, members }) + "\n");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function readMembers(manager: AccountManager): Member[] {
  const fd = openSync(join(manager.getConfigDir(), fileName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Internal sending requires a private, owner-controlled policy file.");
    }
    const policy = JSON.parse(readFileSync(fd, "utf8"));
    if (policy.version !== 1 || !Array.isArray(policy.members) || policy.members.length !== 3) throw new Error("Invalid internal sending policy.");
    return policy.members;
  } finally { closeSync(fd); }
}

/** Revalidate against disk at the point of sending. An unusable policy leaves normal approval in effect. */
export function allowsInternalSending(manager: AccountManager, spec: InternalSend): boolean {
  if (!tools.has(spec.tool) || (spec.reason !== undefined && spec.reason !== "approval") || spec.taintedBy !== undefined) return false;
  try {
    const saved = readMembers(manager);
    const members = currentMembers(manager, saved.map(member => member.alias));
    if (members.some((m, i) => m.accountId !== saved[i].accountId || m.email !== saved[i].email || m.preset !== saved[i].preset)) return false;
    const sender = members.find(member => member.alias === spec.account);
    if (!sender || sender.accountId !== spec.accountId || strictAddress(spec.accountEmail ?? "") !== sender.email ||
        (spec.from !== undefined && strictAddress(spec.from) !== sender.email)) return false;
    const config = manager.getAccount(sender.alias);
    if (config.readOnly || config.draftsOnly || ![spec.to, spec.cc, spec.bcc].every(Array.isArray)) return false;
    const recipients = [...spec.to, ...spec.cc, ...spec.bcc].map(strictAddress);
    const addresses = members.map(member => member.email);
    return recipients.length > 0 && recipients.every(address => address !== null && addresses.includes(address));
  } catch {
    return false;
  }
}
