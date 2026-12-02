import type { AccountConfig } from "./accounts.js";
import type { MailProvider } from "./providers/interface.js";
import { GmailProvider } from "./providers/gmail.js";
import { getGmailClient } from "./auth/gmail-oauth.js";
import { createProvider as boundImapProvider, type ProviderHooks } from "./auth/bound-provider.js";
export { createImapProvider, type ProviderHooks } from "./auth/bound-provider.js";

// Builds a connected provider for one account. Shared by the MCP server and
// the approve CLI so both send through exactly the same code.
export async function createProvider(alias: string, config: AccountConfig, configDir: string, hooks: ProviderHooks = {}): Promise<MailProvider> {
  if (config.provider === "gmail") {
    const gmail = await getGmailClient(configDir, alias);
    return new GmailProvider(gmail);
  }

  if (config.provider === "imap") {
    return boundImapProvider(alias, config, configDir, hooks);
  }

  if (config.provider === "jmap") {
    const { decryptJmapCredentials } = await import("./auth/jmap-auth.js");
    const passphrase = process.env.MAILASTER_PASSPHRASE;
    if (!passphrase) {
      throw new Error(`JMAP account "${alias}" requires MAILASTER_PASSPHRASE to decrypt credentials. Set it in your MCP server environment.`);
    }
    const creds = decryptJmapCredentials(configDir, alias, passphrase);

    const { JmapProvider } = await import("./providers/jmap.js");
    return new JmapProvider(
      config.host,
      config.email,
      creds.username,
      creds.password,
      config.sessionUrl,
    );
  }

  throw new Error(`Unknown provider type: "${(config as any).provider}"`);
}
