import type { PendingAttachment, PendingSend } from "./pending.js";
import { MAX_TOTAL_ATTACHMENT_BYTES, loadAttachmentFromPath } from "./security/attachment-loader.js";
import { sha256 } from "./providers/delivery.js";
import { checkPrivateCopy } from "./batch.js";
import type { Attachment } from "./providers/interface.js";

// An index always refers to this page's original files. A picked file is
// resolved on the server from a private, page-scoped handle, never a UI path.
// Dropped bytes are reachable only in the live review, never via a serialized request.
type ReviewAttachment = PendingAttachment & { readDrop?: () => Buffer };
export type ReviewedEdit = { subject: string; body: string; files: (number | ReviewAttachment)[] };
export type PickedFile = { id: string; file: ReviewAttachment };
export const exactKeys = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

export function parseEdit(s: PendingSend, raw: Record<string, unknown>, picks: Map<string, PickedFile>): ReviewedEdit {
  if (
    !exactKeys(raw, ["id", "subject", "body", "files"]) ||
    raw.id !== s.id ||
    typeof raw.subject !== "string" ||
    typeof raw.body !== "string" ||
    raw.body.length > 500000 ||
    !Array.isArray(raw.files) ||
    new Set(raw.files).size !== raw.files.length
  )
    throw Error("Invalid review fields");
  let total = 0;
  const files = raw.files.map((ref) => {
    const selected = typeof ref === "string" ? picks.get(ref) : undefined;
    const index = typeof ref === "number" && Number.isSafeInteger(ref) && ref >= 0;
    const file = index ? s.attachments[ref] : selected?.id === s.id ? selected.file : undefined;
    if (!file || (s.batch && (/\.eml$/i.test(file.name) || file.mimeType === "message/rfc822")))
      throw Error("Unavailable attachment");
    total += file.size;
    if (total > (s.sendLimits?.attachmentBytes ?? MAX_TOTAL_ATTACHMENT_BYTES)) throw Error("Attachments exceed limit");
    return index ? (ref as number) : file;
  });
  if (s.attachments.some((a, i) => a.cid && !files.includes(i))) throw Error("Keep inline images");
  return { subject: raw.subject, body: raw.body, files };
}

export function checkedLocalFile(file: ReviewAttachment, limit?: number): Attachment {
  const loaded = file.readDrop
    ? { filename: file.name, mimeType: file.mimeType ?? "application/octet-stream", data: file.readDrop() }
    : loadAttachmentFromPath(file.path, limit);
  if (loaded.filename !== file.name || loaded.data.length !== file.size || sha256(loaded.data) !== file.sha256)
    throw Error("Attachment changed since review");
  return loaded;
}

export function preflightFiles(s: PendingSend, edit: ReviewedEdit, recipients: string[], checked: Set<string>) {
  for (const ref of edit.files) {
    const file: ReviewAttachment = typeof ref === "number" ? s.attachments[ref] : ref;
    if (!file.path && !file.readDrop) continue; // Draft and forwarded MIME parts are verified by the provider.
    const key = JSON.stringify([file.path, file.sha256, file.name, file.size]);
    if (checked.has(key)) continue;
    const loaded = checkedLocalFile(file, s.sendLimits?.attachmentBytes);
    if (s.batch) checkPrivateCopy(recipients, [file.name, loaded.data]);
    checked.add(key);
  }
}
