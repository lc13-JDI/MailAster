import type { PendingSend } from "./pending.js";
import type { MailProvider } from "./providers/interface.js";
import { sha256 } from "./providers/delivery.js";
import { MAX_TOTAL_ATTACHMENT_BYTES } from "./security/attachment-loader.js";

type DraftReview = Pick<PendingSend, "from" | "to" | "cc" | "bcc" | "subject" | "body" | "html" | "attachments">;

export async function reviewDraft(provider: MailProvider, draftId: string): Promise<DraftReview> {
  const draft = await provider.readMessage(draftId);
  const attachments = [];
  let total = 0;
  for (const part of draft.attachments) {
    // BODYSTRUCTURE sizes can describe the transfer encoding. Show the actual
    // decoded bytes and bind the review to each file, including duplicate names.
    const attachment = await provider.downloadAttachment(draftId, part.id);
    total += attachment.data.length;
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) throw new Error("Draft attachments exceed the total size limit.");
    attachments.push({ path: "", name: attachment.filename, size: attachment.data.length, sha256: sha256(attachment.data) });
  }
  return {
    from: draft.from, to: draft.to, cc: draft.cc, bcc: draft.bcc,
    subject: draft.subject, body: draft.body, html: !!draft.bodyIsHtml, attachments,
  };
}
