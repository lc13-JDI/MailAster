import { registerTool, lookupAccount } from "./registry.js";
import { markTainted } from "../security/taint.js";
import { MAX_ATTACHMENT_BYTES } from "../security/attachment-loader.js";
import { attachmentDestination, saveAttachment } from "../security/save-path.js";

registerTool(
  {
    name: "download_attachment",
    description: "Download an email attachment to a safe directory",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        message_id: { type: "string", description: "Message ID" },
        attachment_id: { type: "string", description: "MIME part ID from read_email, or a unique attachment filename" },
        save_to: { type: "string", description: `Directory under MAILASTER_DOWNLOAD_DIR. Without a configured root, defaults to ~/Downloads/mailaster and also permits /tmp.` },
      },
      required: ["account", "message_id", "attachment_id"],
    },
  },
  async (args, ctx) => {
    const account = args.account as string;
    const messageId = args.message_id as string;
    const attachmentId = args.attachment_id as string;
    const dir = attachmentDestination(args.save_to as string | undefined);
    const provider = await ctx.getProvider(account);
    const result = await provider.downloadAttachment(messageId, attachmentId);
    if (result.data.length > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds the 25 MiB limit.");
    const saved = saveAttachment(dir, result.filename, result.data, [account, result.messageKey ?? messageId, result.partId ?? attachmentId]);
    markTainted(account, lookupAccount(ctx, account), "download_attachment", `attachment from message ${messageId}`);
    return { content: [{ type: "text", text: JSON.stringify({ ...saved, mimeType: result.mimeType }) }] };
  }
);
