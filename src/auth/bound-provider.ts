import type { AccountConfig, ImapAccountConfig } from "../accounts.js";
import type { MailProvider } from "../providers/interface.js";
import { imapConnection, smtpConnection, connectionFailure, type Credentials } from "./imap-connection.js";
import { keychain } from "./keychain.js";
import { verifyPreset } from "./presets.js";

export interface ProviderHooks {
  /** IMAP connections time out after ~30 min idle and emit `close`; the server uses this to evict its cache. */
  onImapClose?: () => void;
}

export async function createProvider(alias: string, config: AccountConfig, _configDir: string, hooks: ProviderHooks = {}): Promise<MailProvider> {
  if (config.provider !== "imap") throw new Error("The macOS account worker supports QQ, Fudan and 163 IMAP presets.");
  verifyPreset(config);
  const password = await keychain.read(config.credentialRef!, config);
  return createImapProvider(alias, config, { username: config.email, password }, hooks);
}

export async function createImapProvider(alias: string, config: ImapAccountConfig, creds: Credentials, hooks: ProviderHooks = {}): Promise<MailProvider> {
  const imap = imapConnection(config, creds);
  try { await imap.connect(); }
  catch (err) { imap.close(); throw new Error(connectionFailure(err)); }
  imap.once("close", () => hooks.onImapClose?.());
  const smtp = smtpConnection(config, creds);
  const { ImapProvider } = await import("../providers/imap.js");
  return new ImapProvider(imap, smtp, config.email, config.accountId ?? alias, config.selfAliases, config.preset);
}
