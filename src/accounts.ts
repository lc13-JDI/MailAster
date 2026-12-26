import { existsSync, readFileSync, rmSync, mkdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Preset } from "./auth/presets.js";
import { ensureDir } from "./security/permissions.js";

// Per-account safety settings. All optional; an account with none of them set
// behaves as before. They are read from accounts.json and can be set when the
// account is created, but no tool can loosen them afterwards: that takes an
// edit to the file, so a prompt-injected session cannot switch them off.
export interface AccountGuards {
  readOnly?: boolean;
  draftsOnly?: boolean;
  allowedRecipients?: string[];
  dailySendLimit?: number;
  /** Legacy metadata. Every binding now requires a live human chat review. */
  approval?: "external";
  /** What happens to sends once this session has read mail from a sender the account never wrote to. */
  untrustedReadLock?: "approval" | "refuse";
  /** authserv-id of the account's own mail server in Authentication-Results, needed for the lock to trust any received mail. Gmail defaults to mx.google.com. Only settable in accounts.json. */
  authservId?: string;
  /** Senders (exact addresses and @domain patterns) the untrusted-read lock may trust, and only when their mail passes DMARC. Empty means every third-party message taints. Only settable in accounts.json. */
  trustedSenders?: string[];
}

export interface GmailAccountConfig extends AccountGuards {
  provider: "gmail";
  email: string;
}

export interface ImapAccountConfig extends AccountGuards {
  provider: "imap";
  email: string;
  preset?: Preset;
  /** Display name of the primary mailbox. Never used for SMTP routing. */
  displayName?: string;
  accountId?: string;
  credentialRef?: string;
  retiredCredentialRefs?: string[];
  unlinking?: boolean;
  selfAliases?: string[];
  sentArchive?: "server" | "append";
  host: string;
  port: number;
  /** Absent for incoming-only presets. Never infer an SMTP endpoint. */
  smtpHost?: string;
  smtpPort?: number;
}

export interface JmapAccountConfig extends AccountGuards {
  provider: "jmap";
  email: string;
  host: string;
  sessionUrl?: string;
}

export type AccountConfig = GmailAccountConfig | ImapAccountConfig | JmapAccountConfig;

interface AccountsFile {
  accounts: Record<string, AccountConfig>;
}

const ALIAS_PATTERN = /^[a-zA-Z0-9_-]+$/;
const ALLOWED_RECIPIENT_PATTERN = /^(@[a-z0-9.-]+\.[a-z]{2,}|[^\s@]+@[a-z0-9.-]+\.[a-z]{2,})$/i;

export function validateGuards(guards: AccountGuards): void {
  for (const field of ["allowedRecipients", "trustedSenders"] as const) {
    const list = guards[field];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      throw new Error(`${field} must be an array of addresses or @domain patterns`);
    }
    for (const entry of list) {
      if (typeof entry !== "string" || !ALLOWED_RECIPIENT_PATTERN.test(entry.trim())) {
        throw new Error(`Invalid ${field} entry "${entry}". Use an exact address (user@example.com) or a domain pattern (@example.com).`);
      }
    }
  }
  if (guards.dailySendLimit !== undefined) {
    if (!Number.isInteger(guards.dailySendLimit) || guards.dailySendLimit < 0) {
      throw new Error("dailySendLimit must be a non-negative integer");
    }
  }
  if (guards.approval !== undefined && guards.approval !== "external") {
    throw new Error(`approval must be "external" (got ${JSON.stringify(guards.approval)})`);
  }
  if (guards.untrustedReadLock !== undefined && guards.untrustedReadLock !== "approval" && guards.untrustedReadLock !== "refuse") {
    throw new Error(`untrustedReadLock must be "approval" or "refuse" (got ${JSON.stringify(guards.untrustedReadLock)})`);
  }
  if (guards.authservId !== undefined && (typeof guards.authservId !== "string" || !/^[a-z0-9][a-z0-9.-]*$/i.test(guards.authservId))) {
    throw new Error(`authservId must be a hostname such as "mx.example.com" (got ${JSON.stringify(guards.authservId)})`);
  }
}

// Every field that changes what the model may do. An account carrying any of
// them can be neither removed nor re-created from a tool call, so none of
// them can be dropped or swapped out from here.
export const GUARD_KEYS = ["readOnly", "draftsOnly", "allowedRecipients", "dailySendLimit", "approval", "untrustedReadLock", "authservId", "trustedSenders"] as const;

export function hasGuards(config: AccountGuards): boolean {
  return GUARD_KEYS.some((key) => config[key] !== undefined && !(Array.isArray(config[key]) && (config[key] as string[]).length === 0));
}

export function guardNames(config: AccountGuards): string {
  return GUARD_KEYS.filter((k) => config[k] !== undefined).join(", ");
}

export class AccountManager {
  private configDir: string;
  private configPath: string;
  private data: AccountsFile;

  constructor(configDir?: string) {
    this.configDir = configDir ?? process.env.MAILASTER_CONFIG_DIR ?? join(homedir(), ".mailaster");
    this.configPath = join(this.configDir, "accounts.json");
    ensureDir(this.configDir);
    this.data = this.load();
  }

  private load(): AccountsFile {
    if (!existsSync(this.configPath)) {
      return { accounts: {} };
    }
    const raw = readFileSync(this.configPath, "utf-8");
    const parsed = JSON.parse(raw) as AccountsFile;
    for (const [alias, config] of Object.entries(parsed.accounts ?? {})) {
      try {
        validateGuards(config);
      } catch (err) {
        throw new Error(`accounts.json: account "${alias}": ${(err as Error).message}`);
      }
    }
    return parsed;
  }

  private save(): void {
    const tmp = join(this.configDir, `.accounts-${randomUUID()}`);
    try {
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600, flag: "wx", flush: true });
      renameSync(tmp, this.configPath);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }

  refresh(): void {
    this.data = this.load();
  }

  // The local UI may be open for minutes. Compare the original binding again inside
  // the lock before exposing any verified replacement to a running MCP process.
  changeBinding(alias: string, expected: AccountConfig | undefined, replacement?: ImapAccountConfig): void {
    if (!ALIAS_PATTERN.test(alias) || Object.hasOwn(Object.prototype, alias)) throw new Error("Invalid account alias.");
    const lock = join(this.configDir, ".accounts-lock");
    if (process.platform === "darwin") {
      // shlock releases stale PID locks when the process that owned one dies.
      const result = spawnSync("/usr/bin/shlock", ["-p", String(process.pid), "-f", lock], { stdio: "ignore" });
      if (result.status !== 0) throw new Error("Could not lock the account file. Retry after any other account change finishes.");
    } else {
      mkdirSync(lock, { mode: 0o700 });
    }
    try {
      this.refresh();
      if (JSON.stringify(this.data.accounts[alias]) !== JSON.stringify(expected)) throw new Error("Account binding changed. Reopen account setup.");
      if (replacement) {
        validateGuards(replacement);
        this.data.accounts[alias] = replacement;
      } else {
        delete this.data.accounts[alias];
      }
      this.save();
    } finally {
      if (process.platform === "darwin") unlinkSync(lock);
      else rmdirSync(lock);
    }
  }

  listAccounts(): Record<string, AccountConfig> {
    return { ...this.data.accounts };
  }

  getAccount(alias: string): AccountConfig {
    const account = this.data.accounts[alias];
    if (!Object.hasOwn(this.data.accounts, alias) || !account) {
      throw new Error(`Account "${alias}" not found`);
    }
    return account;
  }

  addAccount(alias: string, config: AccountConfig): void {
    if (!ALIAS_PATTERN.test(alias)) {
      throw new Error(`Invalid alias "${alias}". Use only letters, numbers, hyphens, underscores.`);
    }
    if (this.data.accounts[alias]) {
      throw new Error(`Account "${alias}" already exists. Its address, provider and safety settings cannot be changed from here: edit accounts.json, or use reauth to refresh a Gmail token.`);
    }
    validateGuards(config);
    this.data.accounts[alias] = config;
    try {
      ensureDir(join(this.configDir, "accounts", alias));
      this.save();
    } catch (err) {
      delete this.data.accounts[alias];
      throw err;
    }
  }

  removeAccount(alias: string): void {
    const existing = this.data.accounts[alias];
    if (!existing) {
      throw new Error(`Account "${alias}" not found`);
    }
    if (hasGuards(existing)) {
      throw new Error(`Account "${alias}" has safety settings (${guardNames(existing)}) and cannot be removed from here, since removing and re-adding it would drop them. Edit accounts.json to remove it.`);
    }
    delete this.data.accounts[alias];
    const accountDir = join(this.configDir, "accounts", alias);
    if (existsSync(accountDir)) {
      rmSync(accountDir, { recursive: true, force: true });
    }
    this.save();
  }

  getAccountDir(alias: string): string {
    return join(this.configDir, "accounts", alias);
  }

  getConfigDir(): string {
    return this.configDir;
  }
}
