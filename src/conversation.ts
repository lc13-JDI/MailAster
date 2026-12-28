import type { Attachment, EmailMessage, MailProvider } from "./providers/interface.js";
import { htmlToVisibleText } from "./security/html-text.js";
import { AttachmentLimitError } from "./security/attachment-limits.js";
import { MAX_TOTAL_ATTACHMENT_BYTES } from "./security/attachment-loader.js";
import { stripInvisibleChars } from "./security/sanitize.js";
import { sha256 } from "./providers/delivery.js";
import type { PendingAttachment } from "./pending.js";

const replyMark = "---------- 原邮件 ----------";
const forwardMark = "---------- Forwarded message ----------";
const clean = (v: string) => stripInvisibleChars(v).text.replace(/\r\n?/g, "\n");

export function quoteMessage(source: EmailMessage, kind: "reply" | "forward", privateList = false): string {
  const reply = kind === "reply";
  const labels = [
    reply ? replyMark : forwardMark,
    "发件人：" + source.from,
    "日期：" + (source.headerDate || source.date),
    "主题：" + source.subject,
  ];
  const group = source.to.length + source.cc.length > 1;
  const conceal = privateList || group;
  if (!reply && group) labels.push("[已隐藏原收件名单]");
  if (!conceal && !reply) {
    if (source.to.length) labels.push("收件人：" + source.to.join(", "));
    if (source.cc.length) labels.push("抄送：" + source.cc.join(", "));
  }
  const cids = reply ? [] : source.attachments.flatMap((a) => (a.cid ? [a.cid] : []));
  const plain = clean(source.bodyIsHtml ? htmlToVisibleText(source.body, cids).text : source.body);
  const history = redactHistory(plain, conceal);
  return clean(labels.join("\n")) + "\n\n" + (reply ? history.replace(/^/gm, "> ") : history);
}

export function redactHistory(plain: string, conceal: boolean): string {
  // An earlier mailer may have pasted a folded address header into the body.
  let suppressContinuation = false;
  return plain
    .split("\n")
    .flatMap((line) => {
      const value = line.replace(/^(?:[ \t]*>[ \t]?)+/, "");
      const blind = /^[ \t]*(?:bcc|密送|密件抄送|暗送)\s*[:：]/i.test(value);
      if (blind || (conceal && /^[ \t]*(?:to|cc|收件人|收信人|抄送)\s*[:：]/i.test(value))) {
        suppressContinuation = true;
        return [blind ? "[已隐藏密送字段]" : "[已隐藏历史收件信息]"];
      }
      if (suppressContinuation && /^[ \t]+\S/.test(value)) return [];
      suppressContinuation = false;
      return [line];
    })
    .join("\n");
}

export function mergeBody(body: string, quote?: string): string {
  return quote ? body + "\n\n" + quote : body;
}

export function splitReply(text: string) {
  const normalized = text.replace(/\r\n/g, "\n");
  const i = normalized.indexOf("\n\n" + replyMark + "\n发件人：");
  return i < 0 ? { body: text, quote: undefined } : { body: normalized.slice(0, i), quote: normalized.slice(i + 2) };
}

export async function sourceFiles(provider: MailProvider, source: EmailMessage, used = 0, limit = MAX_TOTAL_ATTACHMENT_BYTES) {
  const files: Attachment[] = [];
  const specs: PendingAttachment[] = [];
  for (const part of source.attachments) {
    const file = await provider.downloadAttachment(source.id, part.id, limit - used);
    used += file.data.length;
    if (used > limit) throw new AttachmentLimitError(limit);
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType) || /[\r\n\0]/.test(file.filename))
      throw Error("Unsafe attachment metadata.");
    const cid = part.cid;
    files.push({ filename: file.filename, data: file.data, mimeType: file.mimeType, cid });
    specs.push({
      path: "",
      name: file.filename,
      size: file.data.length,
      sha256: sha256(file.data),
      part: part.id,
      mimeType: file.mimeType,
      cid,
    });
  }
  return { files, specs };
}

export function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Only text and validated local CID references are emitted. Never load remote images.
export function composeBody(body: string, quote: string | undefined, html: boolean, files: Attachment[] = []) {
  if (!quote) return { body, html };
  const images = files.filter((f) => f.cid);
  if (!html && !images.length) return { body: mergeBody(body, quote), html: false };
  const intro = html ? body : "<pre>" + escapeHtml(body) + "</pre>";
  const imageTags = images.map(
    (f) =>
      '<img src="cid:' +
      escapeHtml(f.cid!) +
      '" style="max-width:100%;height:auto" alt="' +
      escapeHtml(f.filename) +
      '">',
  );
  const placed = new Set<number>();
  const history = escapeHtml(quote).replace(/【内嵌图片 ([1-9]\d{0,2})】/g, (marker, number) => {
    const index = Number(number) - 1;
    if (!imageTags[index]) return marker;
    placed.add(index);
    return imageTags[index];
  });
  const inline = imageTags.filter((_, i) => !placed.has(i)).join("");
  return {
    body: intro + '<blockquote><pre style="white-space:pre-wrap">' + history + "</pre>" + inline + "</blockquote>",
    html: true,
  };
}
