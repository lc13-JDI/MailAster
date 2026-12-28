import { splitWebDraft } from "./fudan-web.js";
import { splitReply } from "./conversation.js";
import type { PendingSend } from "./pending.js";
import type { MailProvider } from "./providers/interface.js";
import { sha256 } from "./providers/delivery.js";
import { AttachmentLimitError } from "./security/attachment-limits.js";
import { MAX_TOTAL_ATTACHMENT_BYTES } from "./security/attachment-loader.js";

type DraftReview = Pick<
  PendingSend,
  "from" | "to" | "cc" | "bcc" | "subject" | "body" | "html" | "attachments" | "quote" | "webQuote" | "references" | "inReplyTo"
>;

export async function reviewDraft(provider: MailProvider, draftId: string, web = false, limit = MAX_TOTAL_ATTACHMENT_BYTES): Promise<DraftReview> {
  const draft = web ? await provider.readMessage(draftId, { preferHtml: true }) : await provider.readMessage(draftId);
  const native = web ? splitWebDraft(draft) : undefined;
  const attachments = [];
  let total = 0;
  for (const part of draft.attachments) {
    // BODYSTRUCTURE sizes can describe the transfer encoding. Show the actual
    // decoded bytes and bind the review to each file, including duplicate names.
    const attachment = await provider.downloadAttachment(draftId, part.id, limit - total);
    total += attachment.data.length;
    if (total > limit) throw new AttachmentLimitError(limit);
    attachments.push({
      path: "",
      name: attachment.filename,
      size: attachment.data.length,
      sha256: sha256(attachment.data),
      mimeType: attachment.mimeType,
      ...(part.cid ? { cid: part.cid } : {}),
    });
  }
  const parts = draft.inReplyTo && !draft.bodyIsHtml ? splitReply(draft.body) : undefined;
  return {
    from: draft.from,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    inReplyTo: draft.inReplyTo,
    references: draft.references,
    subject: draft.subject,
    ...(parts?.quote ? parts : { body: draft.body }),
    html: !!draft.bodyIsHtml,
    ...native,
    attachments,
  };
}
