import { readSync, writeSync } from "node:fs";
import type { ImapAccountConfig } from "../accounts.js";

declare const MAILASTER_SEALED_WORKER: boolean | undefined;
interface Binding { accountId?: string; preset?: string; email: string }
type Request = { op: "prompt"; alias: string; preset: string; email?: string } |
  { op: "authorize-upgrade"; alias: string; ref: string; binding: Binding } |
  { op: "read"; ref: string; binding: Binding } | { op: "delete"; ref: string; binding: Binding } |
  { op: "create"; ref: string; binding: Binding; password: string } | { op: "confirm"; review: string };

const keychainErrors = {
  "keychain-upgrade-command-required": "Run the installed MailAster account authorize-upgrade command for this alias.",
  "keychain-upgrade-foreground-required": "Run account authorize-upgrade yourself in a foreground terminal.",
  "keychain-quiet-unavailable": "MailAster could not disable macOS Keychain prompts. The credential operation stopped.",
  "keychain-interaction-required": "macOS Keychain requires user interaction to access this credential. MailAster stopped without opening a Keychain prompt.",
  "keychain-locked": "The macOS keychain containing this credential is locked.",
  "keychain-access-denied": "macOS Keychain denied MailAster access to this credential.",
  "keychain-item-missing": "The credential for this binding was not found in macOS Keychain.",
  "keychain-unavailable": "The macOS keychain for this credential is unavailable.",
  "keychain-cancelled": "The macOS Keychain operation was cancelled.",
  "keychain-item-exists": "A macOS Keychain item already exists for this credential reference.",
  "keychain-binding-mismatch": "The stored macOS Keychain record does not match this account binding.",
  "keychain-operation-failed": "The macOS Keychain operation failed.",
} as const;

export class KeychainAccessError extends Error {
  constructor(readonly code: keyof typeof keychainErrors) {
    super(keychainErrors[code]);
    this.name = "KeychainAccessError";
  }
}

function transfer(buffer: Buffer, write: boolean) {
  for (let offset = 0; offset < buffer.length;) {
    const count = write ? writeSync(3, buffer, offset, buffer.length - offset) : readSync(3, buffer, offset, buffer.length - offset, null);
    if (!count) throw new Error("MailAster authorization channel closed.");
    offset += count;
  }
}

// Only the sealed worker has the other end of this launcher's socketpair.
// There is no public socket, file, CLI flag or RPC that returns a secret.
export async function nativeRequest<T>(request: Request): Promise<T> {
  if (typeof MAILASTER_SEALED_WORKER === "undefined" || !MAILASTER_SEALED_WORKER) {
    throw new Error("Use the installed MailAster macOS executable for account access.");
  }
  const payload = Buffer.from(JSON.stringify(request));
  if (payload.length > 96 * 1024 * 1024) throw new Error("Local authorization request is too large.");
  const header = Buffer.alloc(4);
  try {
    header.writeUInt32BE(payload.length);
    transfer(header, true);
    transfer(payload, true);
    transfer(header, false);
    const size = header.readUInt32BE();
    if (!size || size > 128 * 1024) throw new Error("Invalid local authorization response.");
    const result = Buffer.alloc(size);
    try {
      transfer(result, false);
      const response = JSON.parse(result.toString("utf8"));
      if (response.error) {
        if (typeof response.error === "string" && Object.hasOwn(keychainErrors, response.error)) {
          throw new KeychainAccessError(response.error as keyof typeof keychainErrors);
        }
        throw new Error(response.error === "cancelled" ? "Account binding cancelled." : "macOS account authorization failed. Check the login keychain and account binding.");
      }
      return response.value as T;
    } finally { result.fill(0); }
  } finally { payload.fill(0); }
}

function binding(config: ImapAccountConfig): Binding {
  return { accountId: config.accountId, preset: config.preset, email: config.email };
}

export const keychain = {
  authorizeUpgrade: (alias: string, ref: string, config: ImapAccountConfig) =>
    nativeRequest<"already-accessible" | "access-approved">({op:"authorize-upgrade", alias, ref, binding:binding(config)}),
  prompt: (alias: string, preset: string, email?: string) =>
    nativeRequest<{ username: string; password: string }>({ op: "prompt", alias, preset, email }),
  read: (ref: string, config: ImapAccountConfig) => nativeRequest<string>({ op: "read", ref, binding: binding(config) }),
  create: (ref: string, password: string, config: ImapAccountConfig) => nativeRequest<boolean>({ op: "create", ref, password, binding: binding(config) }),
  remove: (ref: string, config: ImapAccountConfig) => nativeRequest<boolean>({ op: "delete", ref, binding: binding(config) }),
};
