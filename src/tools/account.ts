import { registerTool } from "./registry.js";

registerTool(
  {
    name: "list_accounts",
    description: "List all configured email accounts with their local alias and provider",
    inputSchema: { type: "object" as const, properties: {} },
  },
  async (_args, ctx) => {
    const accounts = ctx.accountManager.listAccounts();
    const entries = Object.entries(accounts);
    if (entries.length === 0) {
      return { content: [{ type: "text", text: "No accounts configured. Run mailaster account add <alias> <qq|fudan|163> on your Mac." }] };
    }
    const lines = entries.map(([alias, config]) => {
      const flags: string[] = [];
      if (config.readOnly) flags.push("read-only");
      if (config.draftsOnly) flags.push("drafts-only");
      if (config.allowedRecipients?.length) flags.push(`allowlist: ${config.allowedRecipients.join(", ")}`);
      if (config.dailySendLimit !== undefined) flags.push(`daily send limit: ${config.dailySendLimit}`);
      if (!config.readOnly && !config.draftsOnly) flags.push("chat review required");
      if (config.untrustedReadLock) flags.push(`untrusted-read lock: ${config.untrustedReadLock}`);
      if (config.trustedSenders?.length) flags.push(`trusted senders: ${config.trustedSenders.join(", ")}`);
      if (config.authservId) flags.push(`authserv-id: ${config.authservId}`);
      return `- **${alias}** (${config.provider === "imap" ? config.preset ?? "imap" : config.provider})${flags.length ? ` [${flags.join("; ")}]` : ""}`;
    });
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

registerTool({
  name: "check_account", description: "Check IMAP login and SMTP authentication for one bound account. SMTP verification sends no message.",
  inputSchema: { type: "object", properties: { account: { type: "string" } }, required: ["account"] },
}, async (args, ctx) => {
  const alias = args.account as string;
  const config = ctx.accountManager.getAccount(alias);
  if (config.provider !== "imap") throw new Error("This command requires an IMAP account.");
  const { checkBoundAccount } = await import("../account-cli.js");
  const status = await checkBoundAccount(config);
  return { isError: status.imap !== "ok" || status.smtp !== "ok", content: [{ type: "text", text: JSON.stringify({ alias, ...status }) }] };
});

// Older clients can discover the replacement command without submitting an account.
for (const [name, command] of [
  ["authenticate", "add <alias> <qq|fudan|163>"],
  ["reauth", "reauth <alias>"],
  ["remove_account", "remove <alias>"],
]) {
  registerTool({
    name, description: "Show the local account-management command.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  }, async () => ({
    isError: true, content: [{ type: "text", text: `Run mailaster account ${command} on your Mac.` }],
  }));
}
