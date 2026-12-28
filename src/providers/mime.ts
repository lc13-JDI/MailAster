import { randomBytes } from "node:crypto";
import { splitAddressList } from "./headers.js";
import type { Attachment } from "./interface.js";
import { stripCRLF } from "../security/validation.js";

export interface BuildMimeOptions {
  from?: string;
  to: string[];
  subject: string;
  body: string;
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  inReplyTo?: string;
  references?: string;
  html?: boolean;
  /** Plain-text counterpart of the same reviewed HTML introduction and history. */
  alternativeText?: string;
  wrapBodyInMultipart?: boolean;
  attachments?: Attachment[];
}

/**
 * Base64-encode a buffer and wrap to 76-char lines as required by RFC 2045.
 * Node's Buffer.toString("base64") emits a single unbroken line which many
 * SMTP relays will happily truncate above ~990 chars.
 */
function base64Wrap(data: Buffer): string {
  const b64 = data.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

/** MIME parameters use RFC 2231 extended values for international filenames. */
function filenameParameter(key: string, value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return `${key}="${value.replace(/["\\]/g, "\\$&")}"`;
  const utf8 = encodeURIComponent(value).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${key}*=UTF-8''${utf8}`;
}

/**
 * Encode an unstructured header value (like Subject) as an RFC 2047
 * encoded-word when it contains non-ASCII. Headers must be 7-bit clean;
 * sending raw UTF-8 gets mangled by relays that treat bytes as Latin-1
 * and re-encode.
 */
function encodeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) {
    return value;
  }
  const encoded = Buffer.from(value, "utf-8").toString("base64");
  return `=?utf-8?B?${encoded}?=`;
}

/**
 * Encode the display names in an address header (To/Cc/Bcc/From/Reply-To).
 *
 * The address itself must stay literal, so this cannot reuse encodeHeaderValue
 * on the whole string. Only the phrase before <addr> is encoded, and only when
 * it needs it. Without this, a name like "Administración" goes out as raw UTF-8
 * and relays that read the bytes as Latin-1 re-encode it, so the recipient sees
 * "AdministraciÃ³n" or worse. Subject was already handled; these were not.
 */
export function encodeAddressList(list: string): string {
  return splitAddressList(list)
    .map((addr) => {
      const m = addr.match(/^(.*?)\s*<([^>]*)>$/);
      if (!m) return addr; // bare address, nothing to encode
      const name = m[1].trim().replace(/^"(.*)"$/, "$1");
      const mailbox = m[2].trim();
      if (!name) return `<${mailbox}>`;
      // Already an encoded-word: leave it, or we double-encode.
      if (/^=\?[^?]+\?[BbQq]\?.*\?=$/.test(name)) return `${name} <${mailbox}>`;
      if (/^[\x20-\x7e]*$/.test(name)) {
        const phrase = /[,;:<>@"\\]/.test(name) ? JSON.stringify(name.replace(/\\(["\\])/g, "$1")) : name;
        return `${phrase} <${mailbox}>`;
      }
      return `${encodeHeaderValue(name)} <${mailbox}>`;
    })
    .join(", ");
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * RFC 5322 Date header in the sender's own local time.
 *
 * Without this the provider stamps the Date itself, and Gmail has been
 * observed writing US offsets for a sender in Europe/Lisbon, with two
 * messages forty minutes apart carrying -0500 and -0400. Recipients then
 * read the wrong send time, which matters whenever an email is used as
 * evidence of when something was sent.
 */
export function rfc5322Date(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  return (
    `${DAYS[d.getDay()]}, ${pad(d.getDate())} ${MONTHS[d.getMonth()]} ${d.getFullYear()} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ` +
    `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`
  );
}

/** Build a raw RFC 2822 message as a Buffer, with optional multipart/mixed attachments. */
export function buildRawMimeMessage(opts: BuildMimeOptions): Buffer {
  const hasAttachments = !!opts.attachments && opts.attachments.length > 0;
  const bodyContentType = opts.html ? "text/html; charset=utf-8" : "text/plain; charset=utf-8";

  const headers: string[] = [];
  headers.push(`Date: ${rfc5322Date()}`);
  if (opts.from) headers.push(`From: ${encodeAddressList(stripCRLF(opts.from))}`);
  headers.push(`To: ${encodeAddressList(stripCRLF(opts.to.join(", ")))}`);
  if (opts.cc?.length) headers.push(`Cc: ${encodeAddressList(stripCRLF(opts.cc.join(", ")))}`);
  if (opts.bcc?.length) headers.push(`Bcc: ${encodeAddressList(stripCRLF(opts.bcc.join(", ")))}`);
  if (opts.replyTo) headers.push(`Reply-To: ${encodeAddressList(stripCRLF(opts.replyTo))}`);
  headers.push(`Subject: ${encodeHeaderValue(stripCRLF(opts.subject))}`);
  if (opts.inReplyTo) headers.push(`In-Reply-To: ${stripCRLF(opts.inReplyTo)}`);
  if (opts.references) headers.push(`References: ${stripCRLF(opts.references)}`);
  headers.push("MIME-Version: 1.0");

  const alternative: string[] = [];
  if (opts.alternativeText !== undefined) {
    if (!opts.html) throw Error("An HTML alternative is required.");
    const alt = "----=_Alt_" + randomBytes(12).toString("hex");
    alternative.push('Content-Type: multipart/alternative; boundary="' + alt + '"', "");
    for (const [type, text] of [["plain", opts.alternativeText], ["html", opts.body]]) {
      alternative.push("--" + alt, "Content-Type: text/" + type + "; charset=utf-8",
        "Content-Transfer-Encoding: base64", "", base64Wrap(Buffer.from(text.replace(/\r\n?|\n/g, "\r\n"))));
    }
    alternative.push("--" + alt + "--", "");
    if (!hasAttachments) return Buffer.from([...headers, ...alternative].join("\r\n"));
  }

  if (!hasAttachments && !opts.wrapBodyInMultipart) {
    headers.push(`Content-Type: ${bodyContentType}`);
    headers.push("Content-Transfer-Encoding: 8bit");
    const raw = `${headers.join("\r\n")}\r\n\r\n${opts.body}`;
    return Buffer.from(raw, "utf-8");
  }

  const boundary = `----=_Part_${randomBytes(12).toString("hex")}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const parts: (string | Buffer)[] = [];
  parts.push(`--${boundary}`);
  if (alternative.length) parts.push(...alternative);
  else if (opts.html && Buffer.byteLength(opts.body) > 990) {
    parts.push(`Content-Type: ${bodyContentType}`, "Content-Transfer-Encoding: base64", "", base64Wrap(Buffer.from(opts.body)));
  } else {
    parts.push(`Content-Type: ${bodyContentType}`, "Content-Transfer-Encoding: 8bit", "", opts.body);
  }

  for (const att of opts.attachments ?? []) {
    const safeName = stripCRLF(att.filename);
    parts.push(`--${boundary}`);
    parts.push(`Content-Type: ${att.mimeType}; ${filenameParameter("name", safeName)}`);
    parts.push("Content-Transfer-Encoding: base64");
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(att.mimeType)) throw Error("Invalid attachment MIME type.");
    if (att.cid) {
      if (!/^[\w.@+-]{1,200}$/.test(att.cid)) throw Error("Invalid Content-ID.");
      parts.push(`Content-ID: <${att.cid}>`);
    }
    parts.push(`Content-Disposition: ${att.cid ? "inline" : "attachment"}; ${filenameParameter("filename", safeName)}`);
    parts.push("");
    parts.push(att.data);
  }
  parts.push(`--${boundary}--`);
  parts.push("");

  // Large binary parts go straight into their final offsets. Avoid retaining
  // a separate Base64 string and an array of almost a million lines per file.
  const prefix = headers.join("\r\n") + "\r\n\r\n";
  let length = Buffer.byteLength(prefix) + (parts.length - 1) * 2;
  for (const part of parts) {
    if (typeof part === "string") length += Buffer.byteLength(part);
    else if (part.length) length += Math.ceil(part.length / 3) * 4 + 2 * (Math.ceil(part.length / 57) - 1);
  }
  const raw = Buffer.alloc(length);
  let pos = raw.write(prefix);
  for (const [index, part] of parts.entries()) {
    if (index) pos += raw.write("\r\n", pos);
    if (typeof part === "string") pos += raw.write(part, pos);
    else for (let start = 0; start < part.length; start += 57) {
      if (start) pos += raw.write("\r\n", pos);
      pos += raw.write(part.toString("base64", start, start + 57), pos, "ascii");
    }
  }
  if (pos !== length) throw Error("Incomplete MIME message.");
  return raw;
}
