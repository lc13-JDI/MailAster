import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { AccountManager } from "./accounts.js";
import { KeychainAccessError } from "./auth/keychain.js";
import { createProvider } from "./provider-factory.js";
import { getAllToolDefinitions, handleToolCall, type ToolResult } from "./tools/registry.js";
import type { MailProvider } from "./providers/interface.js";

const supported = new Set([
  "list_accounts", "check_account", "list_labels", "search_emails", "read_email", "mark_read", "download_attachment",
  "create_draft", "update_draft", "list_drafts", "send_draft", "send_email", "reply_email", "submit_internal",
]);

export function createToolSession(factory = createProvider) {
  const manager = new AccountManager();
  const validator = new AjvJsonSchemaValidator();
  const definitions = getAllToolDefinitions().filter(d => supported.has(d.name)).map(d =>
    ({ ...d, inputSchema: { ...d.inputSchema, additionalProperties: false } }));
  const schemas = new Map(definitions.map(d => [d.name, validator.getValidator(d.inputSchema)]));
  const cache = new Map<string, { config: string; provider: Promise<MailProvider> }>();
  async function getProvider(alias: string) {
    const config = manager.getAccount(alias);
    const signature = JSON.stringify(config);
    const existing = cache.get(alias);
    if (existing?.config === signature) return existing.provider;
    const evict = () => { if (cache.get(alias)?.provider === provider) cache.delete(alias); };
    const provider = factory(alias, config, manager.getConfigDir(), { onImapClose: evict });
    cache.set(alias, { config: signature, provider });
    try { return await provider; } catch (err) { evict(); throw err; }
  }
  return { definitions, async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const schema = schemas.get(name);
    if (!schema) return { isError: true, content: [{ type: "text", text: "Tool unavailable in this MailAster profile." }] };
    if (!schema(args).valid) return { isError: true, content: [{ type: "text", text: "Invalid tool arguments. Check the tool's input schema." }] };
    manager.refresh();
    const accounts = manager.listAccounts();
    for (const [alias, entry] of cache) {
      if (JSON.stringify(accounts[alias]) !== entry.config) {
        cache.delete(alias);
        void entry.provider.then(p => p.close?.(), () => {});
      }
    }
    try { return await handleToolCall(name, args, { accountManager: manager, getProvider }); }
    catch (error) {
      if (!(error instanceof KeychainAccessError)) throw error;
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  } };
}
