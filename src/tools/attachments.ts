import { registerTool, lookupAccount } from "./registry.js";
import { markTainted } from "../security/taint.js";
import { attachmentDestination, saveAttachmentStream } from "../security/save-path.js";

registerTool(
  {
    name: "download_attachment",
    description: "Download one ordinary attachment (up to 500 MiB decoded) to a safe directory",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        message_id: { type: "string", description: "Message ID" },
        attachment_id: { type: "string", description: "MIME part ID from read_email, or a unique attachment filename" },
        save_to: {
          type: "string",
          description: `Directory under MAILASTER_DOWNLOAD_DIR. Without a configured root, defaults to ~/Downloads/mailaster and also permits /tmp.`,
        },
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
    const save = async (
      info: { filename: string; mimeType: string; messageKey?: string; partId?: string },
      chunks: AsyncIterable<Buffer> | Buffer[],
    ) => {
      const identity = [account, info.messageKey ?? messageId, info.partId ?? attachmentId];
      const saved = await saveAttachmentStream(dir, info.filename, chunks, identity, ctx.signal);
      return { ...saved, mimeType: info.mimeType };
    };
    const saved = provider.streamAttachment
      ? await provider.streamAttachment(messageId, attachmentId, save, ctx.signal)
      : await provider.downloadAttachment(messageId, attachmentId).then((part) => save(part, [part.data]));
    markTainted(account, lookupAccount(ctx, account), "download_attachment", `attachment from message ${messageId}`);
    return { content: [{ type: "text", text: JSON.stringify(saved) }] };
  },
);
