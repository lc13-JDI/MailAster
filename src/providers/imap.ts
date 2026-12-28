import { searchMailboxPage, type SearchFilters } from "./search-page.js";
import { inspectSentArchive, type ArchiveIdentity } from "./sent-diagnostics.js";
import { archiveSentCopy } from "./sent-archive.js";
import type { ImapFlow } from "imapflow";
import type { Preset } from "../auth/presets.js";
import type { Transporter } from "nodemailer";
import { prepareDelivery, sendPrepared, type PreparedDelivery, type SmtpResult } from "./delivery.js";
import { createHash, randomUUID } from "node:crypto";
import { stripCRLF } from "../security/validation.js";
import { decodeAttachment, DownloadLimitError } from "./attachment-stream.js";
import type { DownloadPart } from "./interface.js";
import libmime from "libmime";
import { AttachmentLimitError, MAX_DOWNLOAD_BYTES } from "../security/attachment-limits.js";
import { MAX_ATTACHMENT_BYTES } from "../security/attachment-loader.js";
import { decodeImapId, encodeImapId } from "./imap-id.js";
import { listedFolder } from "./imap-folders.js";
import { mergeHeaderPage } from "./imap-header-page.js";
import { fetchUidRows, readUidFlags } from "./imap-flags.js";
import { buildRawMimeMessage } from "./mime.js";
import { matchesAppendedDraft } from "./draft-append.js";
import { checkDraftSources } from "./draft-diagnostics.js";
import { draftRecipients, ensureReplyPrefix, ensureForwardPrefix, replyRecipients, imapSender } from "./headers.js";
import type {
  MailProvider, ProviderCapabilities, EmailSummary, EmailMessage,
  EmailThread, Label, SendOptions, ReplyOptions, ForwardOptions,
  DraftOptions, AttachmentInfo, Attachment, DraftSummary, UnreadCount, ExportedMessage,
} from "./interface.js";

function formatAddress(addr: { address?: string; name?: string } | undefined): string {
  if (!addr) return "";
  if (!addr.address) return "";
  if (!addr.name || /[<>@\r\n]/.test(addr.name)) return addr.address;
  const name = /[,;:"\\]/.test(addr.name) ? JSON.stringify(addr.name) : addr.name;
  return `${name} <${addr.address}>`;
}

function formatAddresses(addrs: Array<{ address?: string; name?: string }> | undefined): string[] {
  return (addrs ?? []).map(formatAddress).filter(Boolean);
}

/**
 * Canonical RFC 3501 system flags. Servers treat flag names case-insensitively
 * but we emit title case for readability and consistency.
 */
const IMAP_SYSTEM_FLAGS: Record<string, string> = {
  seen: "\\Seen",
  answered: "\\Answered",
  flagged: "\\Flagged",
  deleted: "\\Deleted",
  draft: "\\Draft",
  recent: "\\Recent",
};

/**
 * Cross-provider label vocabulary used by Gmail (`UNREAD`, `STARRED`, etc.)
 * needs to map onto IMAP flags so `modify_email` works the same way across
 * providers. `UNREAD` is the logical inverse of `\Seen` — adding UNREAD means
 * *removing* \Seen and vice versa — so callers of `resolveImapFlags` must
 * cross inverted entries to the opposite operation.
 */
interface ResolvedFlag {
  flag: string;
  /** When true, the caller should apply this flag to the opposite operation. */
  invert: boolean;
}

function resolveImapFlag(name: string): ResolvedFlag {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Empty flag name");
  }

  // UNREAD is the inverse of \Seen — see RFC 3501 §2.3.2.
  if (trimmed.toLowerCase() === "unread") {
    return { flag: "\\Seen", invert: true };
  }
  // STARRED is Gmail's vocabulary for what IMAP calls \Flagged. Mapping here
  // keeps cross-provider callers (markRead/starMessage on a generic provider)
  // working against IMAP without changing their inputs.
  if (trimmed.toLowerCase() === "starred") {
    return { flag: "\\Flagged", invert: false };
  }

  // Strip a leading \ so callers can pass either "Seen" or "\Seen".
  const bare = trimmed.startsWith("\\") ? trimmed.slice(1) : trimmed;
  const canonical = IMAP_SYSTEM_FLAGS[bare.toLowerCase()];
  if (canonical) {
    return { flag: canonical, invert: false };
  }

  // Unknown names pass through as IMAP keywords. RFC 3501 §2.3.2 explicitly
  // permits server-defined and user-defined keywords alongside system flags,
  // and imapflow forwards them to the server. This is a deliberate change
  // from the previous behaviour (throw on anything not in the system-flag
  // set) — it makes the IMAP provider useful for workflows that depend on
  // custom keywords (e.g. `$Junk`, `NonJunk`, project-specific tags).
  return { flag: trimmed, invert: false };
}

/**
 * Resolve `add` and `remove` arrays into the actual `addFlags` / `removeFlags`
 * lists to send to imapflow, with inverted entries (UNREAD) crossed to the
 * opposite operation.
 */
function resolveImapFlags(add: string[], remove: string[]): { addFlags: string[]; removeFlags: string[] } {
  const addFlags: string[] = [];
  const removeFlags: string[] = [];
  for (const name of add) {
    const r = resolveImapFlag(name);
    (r.invert ? removeFlags : addFlags).push(r.flag);
  }
  for (const name of remove) {
    const r = resolveImapFlag(name);
    (r.invert ? addFlags : removeFlags).push(r.flag);
  }
  return { addFlags, removeFlags };
}

/**
 * Resolve the MIME type of an imapflow bodyStructure node.
 *
 * imapflow stores the full Content-Type in `node.type` (e.g. "text/plain",
 * "multipart/alternative") and does not populate a separate `node.subtype` field.
 * The defensive `node.subtype` fallback covers test fixtures and any hypothetical
 * future shape change.
 */
function nodeMimeType(node: any): string {
  if (!node) return "";
  if (node.subtype) return `${node.type}/${node.subtype}`.toLowerCase();
  return (node.type ?? "").toLowerCase();
}

/** Filename advertised by an attachment node, if any. */
function attachmentFilename(node: any): string | undefined {
  return node?.dispositionParameters?.filename ?? node?.parameters?.name;
}

function isAttachmentNode(node: any): boolean {
  return !!node && (node.disposition === "attachment" || nodeMimeType(node) === "message/rfc822" ||
    (node.id && nodeMimeType(node).startsWith("image/")) ||
    (!!attachmentFilename(node) && !nodeMimeType(node).startsWith("multipart/")));
}

/** IMAP numbers a single-part message body as part 1, even when ImapFlow omits its path. */
function collectAttachmentNodes(node: any, out: any[] = []): any[] {
  if (!node) return out;
  if (isAttachmentNode(node)) {
    out.push(node.part ? node : { ...node, part: "1" });
  } else {
    for (const child of node.childNodes ?? []) collectAttachmentNodes(child, out);
  }
  return out;
}

// BODYSTRUCTURE gives transfer-encoded octets. Check the complete section
// before decoding it, so truncated base64 that happens to decode still fails.
async function* fetchAttachmentBody(imap: ImapFlow, uid: number, part: string, size: number, signal?: AbortSignal) {
  const chunkSize = 256 * 1024;
  const incomplete = "Incomplete attachment or changed size. Download the part again.";
  async function fetchSection(section: string | { key: string; start: number; maxLength: number }) {
    signal?.throwIfAborted();
    const msg = await imap.fetchOne(uid, { bodyParts: [section] }, { uid: true });
    const bytes = msg && msg.bodyParts?.get(part);
    if (!msg || msg.uid !== uid || !Buffer.isBuffer(bytes)) throw new Error(incomplete);
    return bytes;
  }

  // Some servers read past a section's end on partial FETCH even though
  // the un-ranged section and its BODYSTRUCTURE length agree.
  if (size <= chunkSize) {
    const bytes = await fetchSection(part);
    if (bytes.length !== size) throw new Error(incomplete);
    yield bytes;
    return;
  }

  let received = 0;
  while (true) {
    const maxLength = Math.min(chunkSize, size - received + 1);
    const bytes = await fetchSection({ key: part, start: received, maxLength });
    if (bytes.length > maxLength || received + bytes.length > size || (!bytes.length && received < size)) {
      throw new Error(incomplete);
    }
    if (bytes.length) yield bytes;
    received += bytes.length;
    // If the final response filled the request, check one byte at the next
    // offset to distinguish the true end from an understated size.
    if (received === size && bytes.length < maxLength) return;
  }
}

/**
 * Walk a bodyStructure and return the part path of the most readable text part.
 * Prefer text/plain, fall back to text/html, skip anything marked as attachment.
 */
function findReadableTextPart(bodyStructure: any, preferHtml = false): { part: string; html: boolean } | undefined {
  if (!bodyStructure) return undefined;
  if (preferHtml) {
    const part = findTextPart(bodyStructure, "text/html");
    if (part) return { part, html: true };
  }
  const plain = findTextPart(bodyStructure, "text/plain");
  if (plain) return { part: plain, html: false };
  const html = findTextPart(bodyStructure, "text/html");
  return html ? { part: html, html: true } : undefined;
}

function findTextPart(node: any, target: string): string | undefined {
  if (!node || isAttachmentNode(node)) return undefined;
  if (nodeMimeType(node) === target && node.part) {
    return node.part;
  }
  for (const child of node.childNodes ?? []) {
    const hit = findTextPart(child, target);
    if (hit) return hit;
  }
  return undefined;
}

/** Collect a readable stream into a UTF-8 string. */
async function readStreamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

const CORRESPONDENCE_MATCH_LIMIT = 50;

// imapflow hands back the requested header lines as one raw buffer; unfold
// continuation lines and keep the Authentication-Results values in order.
function parseAuthResults(headers: Buffer | undefined): string[] {
  if (!headers) return [];
  return headers.toString("utf-8").replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)
    .filter((line) => /^authentication-results:/i.test(line))
    .map((line) => line.replace(/^authentication-results:\s*/i, "").trim());
}

function headerValue(headers: Buffer | undefined, field: "date" | "references" | "in-reply-to"): string {
  if (!headers) return "";
  const line = headers.toString("utf-8").replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/).find(l => l.toLowerCase().startsWith(field + ":"));
  return line?.slice(field.length + 1).trim() ?? "";
}

function isoTime(value: Date | string | undefined): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : "";
}

function readableParentId(value: string | undefined): string | undefined {
  // Some IMAP servers return the entire In-Reply-To as MIME encoded words.
  if (!value || value.length > 4096 || !/^(?:=\?[^?\s]+\?[bq]\?[^?\s]+\?=(?:[ \t]+|$))+$/i.test(value)) return value;
  const decoded = libmime.decodeWords(value);
  return /^<[^<>@\s\x00-\x1f\x7f]+@[^<>@\s\x00-\x1f\x7f]+>$/.test(decoded) ? decoded : value;
}

const draftConflict = "Draft was replaced, moved, or has conflicting copies. List and read drafts again; reconcile any duplicates in the mailbox.";

function hasDeletedFlag(flags: Set<string> | undefined): boolean {
  return flags !== undefined && [...flags].some(flag => flag.toLowerCase() === "\\deleted");
}

function draftRoot(headers: Buffer | undefined, uid: number): number {
  const text = headers?.toString("latin1");
  if (!text || !/\r?\n\r?\n$/.test(text) || !/^[!-9;-~]+:/m.test(text)) {
    throw new Error("Could not verify draft version headers. List and read drafts again.");
  }
  const lines = text.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const markers = lines.filter(line => /^x-mailaster-draft-root(?:[:\s]|$)/i.test(line));
  if (!markers.length) return uid;
  const value = markers.length === 1 && /^x-mailaster-draft-root:([^\r\n]*)$/i.exec(markers[0]);
  const match = value && /^<uid\.([1-9]\d{0,9})>$/.exec(value[1].trim());
  if (!match || Number(match[1]) >= uid) throw new Error("Unrecognized draft revision. List and review the mailbox drafts.");
  return Number(match[1]);
}

function envelopeAddresses(envelope: any): string[] {
  return [...(envelope?.from ?? []), ...(envelope?.to ?? []), ...(envelope?.cc ?? []), ...(envelope?.bcc ?? [])]
    .map((a: any) => (a?.address ?? "").toLowerCase()).filter(Boolean);
}

export class ImapProvider implements MailProvider {
  readonly type = "imap";
  readonly capabilities: ProviderCapabilities = {
    threads: false, filters: false, templates: false,
    signatures: false, vacation: false, unsubscribe: false,
    attachments: true, inboxSummary: true,
  };

  private specialFolderCache: Map<string, string> = new Map();

  constructor(
    private imap: ImapFlow,
    private smtp: Transporter | undefined,
    private email: string,
    private accountKey?: string,
    private selfAliases: string[] = [],
    private preset?: Preset,
  ) {}

  close(): void {
    this.imap.close();
    this.smtp?.close();
  }

  private mailboxValidity(): string {
    const mailbox = this.imap.mailbox;
    if (!mailbox || !mailbox.uidValidity) throw new Error("Mailbox UIDVALIDITY unavailable. Reopen the folder.");
    return mailbox.uidValidity.toString();
  }

  private messageId(folder: string, uid: number, draft = false): string {
    if (!this.accountKey && !draft) return `${folder}:${uid}`;
    return encodeImapId(this.accountKey ?? this.email, folder, this.mailboxValidity(), uid, draft);
  }

  private async lockMessage(raw: string, draftOnly = false) {
    const { folder, uid, uidValidity } = decodeImapId(raw, this.accountKey ?? this.email, !this.accountKey);
    if (draftOnly || raw.startsWith("draft-")) {
      const drafts = await this.findSpecialFolder("\\Drafts");
      if (drafts !== folder) throw new Error(`Message is not in the Drafts folder (${drafts}). List drafts again.`);
    }
    const lock = await this.imap.getMailboxLock(folder);
    try {
      if (uidValidity !== undefined && this.mailboxValidity() !== uidValidity) {
        throw new Error("Mailbox UIDVALIDITY changed. Search the folder or list drafts again.");
      }
      return { lock, folder, uid };
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  private async findSpecialFolder(specialUse: string): Promise<string> {
    if (specialUse !== "\\Drafts" && this.specialFolderCache.has(specialUse)) {
      return this.specialFolderCache.get(specialUse)!;
    }
    const match = listedFolder((await this.imap.list()) ?? [], specialUse);
    if (match.status === "ambiguous") throw new Error(`Ambiguous ${specialUse} folder. Review mailbox folder roles.`);
    const fallback = specialUse.slice(1);
    if (match.status === "unavailable") throw new Error(`Folder "${fallback}" cannot be used as ${specialUse}. Review mailbox folder roles.`);
    // A mailbox can exist without appearing in LIST. Keep the upstream default
    // for operations, but only report roles actually identified during a probe.
    const resolved = match.status === "found" ? match.path : fallback;
    this.specialFolderCache.set(specialUse, resolved);
    return resolved;
  }

  searchPage(filters: SearchFilters) {
    return searchMailboxPage(this.imap, this.accountKey ?? this.email, filters, (folder, msg) => ({
      id: this.messageId(folder, msg.uid),
      from: formatAddress(msg.envelope?.from?.[0]), to: formatAddresses(msg.envelope?.to),
      subject: msg.envelope?.subject ?? "", snippet: "", date: isoTime(msg.internalDate), headerDate: isoTime(msg.envelope?.date),
      labels: [], hasAttachments: collectAttachmentNodes(msg.bodyStructure).length > 0,
      auth: { authenticationResults: parseAuthResults(msg.headers) },
    }));
  }

  async searchMessages(query: string, maxResults: number = 20, folder: string = "INBOX"): Promise<EmailSummary[]> {
    const lock = await this.imap.getMailboxLock(folder);
    try {
      const trimmed = query.trim();
      const isWildcard = trimmed === "" || trimmed === "*";
      const uids = isWildcard
        ? await this.listRecentUids(maxResults)
        : await this.searchByText(trimmed, maxResults);
      if (uids.length === 0) return [];

      const messages = await this.imap.fetchAll(uids, {
        envelope: true, flags: true, bodyStructure: true, uid: true, headers: ["authentication-results"],
      }, { uid: true });

      return messages.map((msg: any) => ({
        id: this.messageId(folder, msg.uid),
        from: formatAddress(msg.envelope?.from?.[0]),
        to: formatAddresses(msg.envelope?.to),
        subject: msg.envelope?.subject ?? "",
        snippet: "",
        date: msg.envelope?.date?.toISOString() ?? "",
        labels: [],
        hasAttachments: collectAttachmentNodes(msg.bodyStructure).length > 0,
        auth: { authenticationResults: parseAuthResults(msg.headers) },
      }));
    } finally {
      lock.release();
    }
  }

  async findMessageIds(query: string, folder?: string, maxResults?: number): Promise<string[]> {
    const messages = await this.searchMessages(query, maxResults ?? 1000, folder);
    return messages.map((m) => m.id);
  }

  private async searchByText(query: string, maxResults: number): Promise<number[]> {
    // imapflow's search() returns sequence numbers without { uid: true }.
    // Without this, the downstream fetchAll treats the seq nums as UIDs and
    // either fetches the wrong rows or returns empty results on a mailbox
    // with expunged messages.
    const searchResult = await this.imap.search(
      { or: [{ subject: query }, { body: query }] },
      { uid: true },
    );
    let uids = searchResult || [];

    // Non-ASCII queries (Cyrillic, CJK, etc.) frequently return empty from IMAP
    // SEARCH even though imapflow sends CHARSET UTF-8: many servers match against
    // the raw RFC 2047-encoded Subject header (=?utf-8?B?...?=) rather than the
    // decoded text, and body search is often unindexed. Fall back to a bounded
    // client-side envelope scan so users aren't told their messages don't exist.
    if (uids.length === 0 && /[^\x00-\x7F]/.test(query)) {
      uids = await this.clientSideEnvelopeSearch(query, maxResults);
    }
    return uids.slice(-maxResults).reverse();
  }

  /**
   * Scan the tail of the open mailbox and match the query against the decoded
   * envelope (subject, from address, from name). Capped to avoid runaway scans
   * on large mailboxes. Returns UIDs to match the searchByText contract.
   */
  private async clientSideEnvelopeSearch(query: string, maxResults: number): Promise<number[]> {
    const status = (this.imap as any).mailbox;
    const total = status?.exists ?? 0;
    if (total === 0) return [];
    const SCAN_LIMIT = 1000;
    const startSeq = Math.max(1, total - SCAN_LIMIT + 1);
    const needle = query.toLowerCase();
    const matches: number[] = [];
    for await (const msg of this.imap.fetch(`${startSeq}:*`, { uid: true, envelope: true })) {
      const subject = (msg.envelope?.subject ?? "").toLowerCase();
      const from = msg.envelope?.from?.[0];
      const fromText = `${from?.name ?? ""} ${from?.address ?? ""}`.toLowerCase();
      if (subject.includes(needle) || fromText.includes(needle)) {
        matches.push(msg.uid);
        if (matches.length >= maxResults) break;
      }
    }
    return matches;
  }

  /** Fetch the N most recent UIDs from the currently locked mailbox. */
  private async listRecentUids(maxResults: number): Promise<number[]> {
    const status = (this.imap as any).mailbox;
    const total = status?.exists ?? 0;
    if (total === 0) return [];
    const startSeq = Math.max(1, total - maxResults + 1);
    const uids: number[] = [];
    for await (const msg of this.imap.fetch(`${startSeq}:*`, { uid: true })) {
      uids.push(msg.uid);
    }
    return uids.sort((a, b) => b - a);
  }

  async readMessage(messageId: string, options?: { preferHtml?: boolean }): Promise<EmailMessage> {
    return this.fetchMessage(messageId, options?.preferHtml);
  }

  async readSentMessage(messageId: string): Promise<EmailMessage> {
    const { folder } = decodeImapId(messageId, this.accountKey ?? this.email, false);
    if (!messageId.startsWith("imap-") || folder !== await this.findSpecialFolder("\\Sent"))
      throw Error("Choose a previous reply from this account's Sent folder.");
    return this.fetchMessage(messageId, true);
  }

  private async fetchMessage(messageId: string, preferHtml = false): Promise<EmailMessage> {
    const { uid, folder, lock } = await this.lockMessage(messageId);
    try {
      const validity = this.mailboxValidity();
      const { rows, flags } = await fetchUidRows(this.imap, [uid], {
        envelope: true, internalDate: true, bodyStructure: true,
        headers: ["authentication-results", "date", "in-reply-to", "references", "list-id", "resent-from", "resent-date"],
      });
      const metadata = rows.filter(row => row.uid === uid && row.envelope);
      if (metadata.length !== 1) throw new Error("Could not identify this message's envelope. Refresh the message.");
      const meta = metadata[0];
      const observedFlags = flags.get(uid);
      const selected = this.imap.mailbox;
      const inDrafts = messageId.startsWith("draft-") || folder.toLowerCase() === "drafts" ||
        (selected && selected.specialUse === "\\Drafts") || observedFlags?.has("\\draft");

      if (messageId.startsWith("draft-") && observedFlags?.has("\\deleted")) throw new Error("Draft was removed. List drafts again.");
      const textPart = findReadableTextPart(meta.bodyStructure, preferHtml);
      let body = "";
      let bodyIsHtml = false;
      if (textPart) {
        // download() decodes transfer-encoding (base64/quoted-printable) and
        // converts non-UTF-8 charsets to UTF-8 for text parts.
        const dl = await this.imap.download(uid, textPart.part, { uid: true });
        if (dl?.content) body = await readStreamToString(dl.content);
        bodyIsHtml = textPart.html;
      } else if (!meta.bodyStructure?.childNodes && !isAttachmentNode(meta.bodyStructure) &&
        (!meta.bodyStructure || nodeMimeType(meta.bodyStructure).startsWith("text/"))) {
        // Single-part message with no explicit part path.
        const dl = await this.imap.download(uid, "TEXT", { uid: true });
        if (dl?.content) body = await readStreamToString(dl.content);
        bodyIsHtml = nodeMimeType(meta.bodyStructure) === "text/html";
      }

      const recipients = inDrafts ? await this.readDraftRecipients(uid) : {
        to: formatAddresses(meta.envelope?.to), cc: formatAddresses(meta.envelope?.cc), bcc: formatAddresses(meta.envelope?.bcc),
      };
      const replyToAddresses = formatAddresses(meta.envelope?.replyTo);
      const date = isoTime(meta.envelope?.date);
      const attachments = extractImapAttachments(meta.bodyStructure);
      const headers = meta.headers?.toString("utf8") ?? "";
      const hasBody = (type: string) => !isAttachmentNode(meta.bodyStructure) &&
        (nodeMimeType(meta.bodyStructure) === type || !!findTextPart(meta.bodyStructure, type));
      if (this.mailboxValidity() !== validity) throw new Error("Mailbox UIDVALIDITY changed while reading this message.");
      return {
        id: messageId,
        from: formatAddress(meta.envelope?.from?.[0]),
        fromAddresses: (meta.envelope?.from ?? []).flatMap(entry => entry.address ? [entry.address] : []),
        ...recipients,
        replyTo: replyToAddresses.join(", ") || undefined,
        replyToAddresses,
        auth: { authenticationResults: parseAuthResults(meta.headers) },
        subject: meta.envelope?.subject ?? "",
        snippet: body.slice(0, 100),
        date, headerDate: headerValue(meta.headers, "date") || date, receivedAt: isoTime(meta.internalDate),
        isRead: observedFlags?.has("\\seen"),
        isDraft: !!inDrafts,
        rfcMessageId: meta.envelope?.messageId,
        inReplyTo: readableParentId(headerValue(meta.headers, "in-reply-to") || meta.envelope?.inReplyTo),
        references: headerValue(meta.headers, "references") || undefined,
        labels: [],
        hasAttachments: attachments.length > 0,
        structure: {
          plain: hasBody("text/plain"), html: hasBody("text/html"),
          embedded: attachments.filter(a => a.mimeType === "message/rfc822").length,
          inlineImages: attachments.filter(a => a.cid).length,
          listId: /^list-id:/im.test(headers), resent: /^resent-(from|date):/im.test(headers),
        },
        body,
        bodyIsHtml: bodyIsHtml || undefined,
        attachments,
      };
    } finally {
      lock.release();
    }
  }

  async getReplyHeaders(messageId: string): Promise<{ inReplyTo?: string; references?: string }> {
    const { uid, lock } = await this.lockMessage(messageId);
    try {
      const meta = await this.imap.fetchOne(uid, { envelope: true, headers: ["references"] }, { uid: true });
      const inReplyTo = meta ? meta.envelope?.messageId : undefined;
      if (!inReplyTo) return {};
      const references = headerValue(meta ? meta.headers : undefined, "references");
      return { inReplyTo, references: references ? `${references} ${inReplyTo}` : inReplyTo };
    } finally {
      lock.release();
    }
  }

  async readThread(threadId: string): Promise<EmailThread> {
    const message = await this.readMessage(threadId);
    return { id: threadId, subject: message.subject, messages: [message] };
  }

  async sendMessage(to: string[], subject: string, body: string, options?: SendOptions & { inReplyTo?: string; references?: string }): Promise<string> {
    if (!this.smtp) throw new Error("SMTP is disabled for this mailbox.");
    const result = await this.smtp.sendMail({
      from: imapSender(this.email, this.selfAliases, options?.from),
      to: stripCRLF(to.join(", ")),
      cc: options?.cc ? stripCRLF(options.cc.join(", ")) : undefined,
      bcc: options?.bcc ? stripCRLF(options.bcc.join(", ")) : undefined,
      subject: stripCRLF(subject),
      inReplyTo: options?.inReplyTo ? stripCRLF(options.inReplyTo) : undefined,
      references: options?.references ? stripCRLF(options.references) : undefined,
      [options?.html ? "html" : "text"]: body,
      attachments: toNodemailerAttachments(options?.attachments),
    });
    return result.messageId ?? "";
  }

  async replyToMessage(messageId: string, body: string, options?: ReplyOptions): Promise<string> {
    const original = await this.fetchMessage(messageId);
    const { to, cc: derivedCc } = replyRecipients(original, !!options?.replyAll, [this.email, ...this.selfAliases]);
    const cc = [...derivedCc, ...(options?.cc ?? [])];
    if (!to.length && !cc.length && !options?.bcc?.length) throw new Error("No reply recipients remain.");
    const subject = ensureReplyPrefix(original.subject);
    const threading = await this.getReplyHeaders(messageId);
    return this.sendMessage(to, subject, body, { from: options?.from, cc: cc?.length ? cc : undefined, bcc: options?.bcc, html: options?.html, attachments: options?.attachments, ...threading });
  }

  async forwardMessage(messageId: string, to: string[], options?: ForwardOptions): Promise<string> {
    const original = await this.fetchMessage(messageId);
    const fwdBody = options?.message
      ? `${options.message}\n\n---------- Forwarded message ----------\n${original.body}`
      : `---------- Forwarded message ----------\n${original.body}`;
    const subject = ensureForwardPrefix(original.subject);
    return this.sendMessage(to, subject, fwdBody, { from: options?.from, html: options?.html, attachments: options?.attachments });
  }

  private async appendDraft(folder: string, to: string[], subject: string, body: string,
    options: DraftOptions | undefined, threading: { inReplyTo?: string; references?: string }, root?: number) {
    const messageId = `<${randomUUID()}@mailaster.local>`;
    const content = buildRawMimeMessage({
      from: imapSender(this.email, this.selfAliases, options?.from), to, subject, body: body.replace(/\r\n|\r|\n/g, "\r\n"),
      cc: options?.cc, bcc: options?.bcc, html: options?.html, attachments: options?.attachments, ...threading,
      // Fudan adds blank lines after APPEND. A closing boundary keeps them outside the body.
      wrapBodyInMultipart: this.preset === "fudan" && !options?.attachments?.length,
    });
    const prefix = `Message-ID: ${messageId}\r\n` + (root ? `X-MailAster-Draft-Root: <uid.${root}>\r\n` : "");
    const raw = Buffer.concat([Buffer.from(prefix), content]);
    const validity = this.mailboxValidity();
    const result = await this.imap.append(folder, raw, ["\\Draft"]);
    if (!result) throw new Error("Draft append was not acknowledged. List drafts before retrying.");
    if (result.uidValidity !== undefined && result.uidValidity.toString() !== validity) {
      throw new Error("Mailbox UIDVALIDITY changed during APPEND. List drafts again.");
    }
    // ImapFlow may infer a UID from the last EXISTS without UIDPLUS. Only
    // APPENDUID binds the UID to this particular command on a busy mailbox.
    let uid = result.uidValidity !== undefined ? result.uid : undefined;
    if (!uid) {
      const matches = await this.imap.search({ header: { "Message-ID": messageId } }, { uid: true });
      if (!matches || matches.length !== 1) throw new Error("Could not uniquely identify the appended draft. List drafts before retrying.");
      const candidate = await this.imap.fetchOne(matches[0], { envelope: true }, { uid: true });
      if (!candidate || candidate.envelope?.messageId !== messageId) {
        throw new Error("Could not verify the appended Message-ID. List drafts before retrying.");
      }
      uid = matches[0];
    }
    return { id: this.messageId(folder, uid, true), uid, raw };
  }

  async createDraft(to: string[], subject: string, body: string, options?: DraftOptions): Promise<string> {
    const threading = options?.inReplyTo ? await this.getReplyHeaders(options.inReplyTo) : {};
    const folder = await this.findSpecialFolder("\\Drafts");
    const lock = await this.imap.getMailboxLock(folder);
    try {
      return (await this.appendDraft(folder, to, subject, body, options, threading)).id;
    } finally {
      lock.release();
    }
  }

  // APPENDUID can arrive without EXISTS, even after NOOP. A fresh SELECT under
  // the same lock establishes the sequence bounds without touching any flags.
  private async checkDraftVersions(root: number, expected: number[]): Promise<void> {
    const selected = this.imap.mailbox, validity = this.mailboxValidity();
    const viewChanged = "Draft mailbox view changed during the version scan. List and read drafts again.";
    if (!selected) throw new Error(viewChanged);
    const reopen = async () => {
      const opened = await this.imap.mailboxOpen(selected.path, { readOnly: selected.readOnly });
      if (opened.path !== selected.path || this.imap.mailbox !== opened || this.mailboxValidity() !== validity ||
          !Number.isSafeInteger(opened.exists) || opened.exists < 0) throw new Error(viewChanged);
      return opened;
    };
    const box = await reopen(), count = box.exists, uidNext = box.uidNext;
    const uidAt = async (seq: number) => {
      const row = await this.imap.fetchOne(seq, { uid: true });
      if (!row || row.seq !== seq || !Number.isSafeInteger(row.uid) || row.uid < seq || row.uid > 0xffffffff) throw new Error(viewChanged);
      return row.uid;
    };
    const matches = new Set<number>();
    let changed = false, previousUid = Infinity;
    const invalidate = () => { changed = true; };
    this.imap.on("exists", invalidate);
    this.imap.on("expunge", invalidate);
    this.imap.on("flags", invalidate);
    try {
      // UIDs increase with sequence positions. Locate the first candidate
      // without downloading headers from older, unrelated drafts.
      let first = 1, high = Math.min(count + 1, root);
      while (first < high) {
        const mid = Math.floor((first + high) / 2);
        if (await uidAt(mid) < root) first = mid + 1;
        else high = mid;
      }
      const tail = !uidNext && count ? await uidAt(count) : undefined;
      for (let end = count; end >= first;) {
        const start = Math.max(first, end - 127);
        let fragments;
        try {
          // Some stores omit a present custom field from HEADER.FIELDS. Use
          // BODY.PEEK[HEADER] for candidates so an extra sibling cannot hide.
          fragments = await this.imap.fetchAll(`${start}:${end}`, { uid: true, flags: true, headers: true });
        } catch { throw new Error("Draft header page read interrupted. List and read drafts again."); }
        for (const row of mergeHeaderPage(fragments, start, end)) {
          if (row.uid < root || row.uid >= previousUid) throw new Error("Draft header page returned inconsistent UID order. List and read drafts again.");
          previousUid = row.uid;
          if (!hasDeletedFlag(row.flags) && draftRoot(row.headers, row.uid) === root) matches.add(row.uid);
        }
        end = start - 1;
        if (changed || this.imap.mailbox !== box || box.exists !== count || this.mailboxValidity() !== validity) {
          throw new Error(viewChanged);
        }
      }
      const final = await reopen();
      const finalUidNext = final.uidNext;
      const finalTail = tail !== undefined ? await uidAt(count) : undefined;
      if (changed || this.imap.mailbox !== final || this.mailboxValidity() !== validity || final.exists !== count ||
          finalUidNext !== uidNext || tail !== finalTail) {
        throw new Error(viewChanged);
      }
      if (expected.some(uid => !matches.has(uid))) throw new Error(`${draftConflict} An expected active version was missing from the scan.`);
      if (matches.size !== expected.length) throw new Error(`${draftConflict} An extra active version was present in the scan.`);
    } finally {
      this.imap.off("exists", invalidate);
      this.imap.off("expunge", invalidate);
      this.imap.off("flags", invalidate);
    }
  }

  async checkDraftPair(olderId: string, newerId: string) {
    const account = this.accountKey ?? this.email;
    const older = decodeImapId(olderId, account, false);
    const newer = decodeImapId(newerId, account, false);
    if (older.uid >= newer.uid || older.folder !== newer.folder || !older.uidValidity || older.uidValidity !== newer.uidValidity ||
        older.folder !== await this.findSpecialFolder("\\Drafts")) {
      throw new Error("Expected two ordered versioned IDs in the same Drafts folder.");
    }
    const lock = await this.imap.getMailboxLock(older.folder, { readOnly: true });
    try {
      const box = this.imap.mailbox;
      if (!box || !box.readOnly || this.mailboxValidity() !== older.uidValidity) throw new Error("Read-only draft identity check failed.");
      const report = await checkDraftSources(this.imap, older.uid, newer.uid, [this.email, ...this.selfAliases].map(email => email.toLowerCase()), collectAttachmentNodes);
      if (this.mailboxValidity() !== older.uidValidity) throw new Error("Draft mailbox identity changed.");
      return report;
    } finally { lock.release(); }
  }

  private async currentDraft(uid: number) {
    const msg = await this.imap.fetchOne(uid, { uid: true, source: true, flags: true }, { uid: true });
    if (!msg || msg.uid !== uid || !msg.source || hasDeletedFlag(msg.flags)) throw new Error("Draft version is no longer available. List drafts again.");
    const crlf = msg.source.indexOf("\r\n\r\n"), lf = msg.source.indexOf("\n\n");
    const boundary = crlf < 0 ? lf : lf < 0 ? crlf : Math.min(crlf, lf);
    if (boundary < 0) throw new Error("Draft source is missing its MIME header boundary. Reopen the draft.");
    const headers = msg.source.subarray(0, boundary + (boundary === crlf ? 4 : 2));
    const root = draftRoot(headers, uid);
    await this.checkDraftVersions(root, [uid]);
    return { root, source: msg.source, threading: { inReplyTo: headerValue(headers, "in-reply-to"), references: headerValue(headers, "references") } };
  }

  private async deleteDraftUid(uid: number): Promise<void> {
    // ImapFlow falls back to mailbox-wide EXPUNGE without UIDPLUS.
    if (!this.imap.capabilities.has("UIDPLUS")) {
      if (this.imap.capabilities.has("MOVE")) {
        const trash = await this.findSpecialFolder("\\Trash");
        if (await this.imap.messageMove(uid, trash, { uid: true })) return;
      }
      throw new Error("This server cannot remove this draft individually. Reconcile it in the mailbox.");
    }
    if (!await this.imap.messageDelete(uid, { uid: true })) throw new Error("Draft cleanup failed. Reconcile the mailbox copies.");
  }

  async updateDraft(draftId: string, to: string[], subject: string, body: string, options?: DraftOptions): Promise<string> {
    const { lock, folder, uid } = await this.lockMessage(draftId, true);
    try {
      if (!this.imap.capabilities.has("UIDPLUS") && !this.imap.capabilities.has("MOVE")) {
        throw new Error("This server cannot clean up an individual draft after replacement. Edit this draft in the mailbox.");
      }
      const previous = await this.currentDraft(uid);
      const next = await this.appendDraft(folder, to, subject, body, options, previous.threading, previous.root);
      const saved = await this.imap.fetchOne(next.uid, { source: true }, { uid: true });
      if (!saved || !saved.source || !matchesAppendedDraft(next.raw, saved.source, this.email.split("@").at(-1))) {
        throw new Error("Replacement draft could not be verified. List and read both versions.");
      }
      await this.checkDraftVersions(previous.root, [uid, next.uid]);
      await this.deleteDraftUid(uid);
      await this.checkDraftVersions(previous.root, [next.uid]);
      return next.id;
    } finally {
      lock.release();
    }
  }

  async readDraftSource(draftId: string): Promise<Buffer> {
    const { lock, uid } = await this.lockMessage(draftId, true);
    try {
      return (await this.currentDraft(uid)).source;
    } finally {
      lock.release();
    }
  }

  async removeDraftVersion(draftId: string, expectedFingerprint?: string): Promise<void> {
    const { lock, uid } = await this.lockMessage(draftId, true);
    try {
      if (expectedFingerprint) {
        const message = await this.imap.fetchOne(uid, { source: true }, { uid: true });
        if (!message) return; // Already cleaned by the server or an earlier repair.
        if (!message.source || createHash("sha256").update(message.source).digest("hex") !== expectedFingerprint) {
          throw new Error("The draft no longer matches the submitted version. Review the mailbox.");
        }
      }
      await this.deleteDraftUid(uid);
      if (await this.imap.fetchOne(uid, { uid: true }, { uid: true })) throw new Error("Draft cleanup incomplete. Recheck the draft folder.");
    } finally {
      lock.release();
    }
  }

  async trashMessages(messageIds: string[]): Promise<void> {
    const trashFolder = await this.findSpecialFolder("\\Trash");
    for (const messageId of messageIds) {
      const { uid, lock } = await this.lockMessage(messageId);
      try {
        await this.imap.messageMove(uid, trashFolder, { uid: true });
      } finally {
        lock.release();
      }
    }
  }

  async listLabels(): Promise<Label[]> {
    const folders = await this.imap.list();
    return folders.map((f: any) => ({
      id: f.path, name: f.path,
      type: f.specialUse ? ("system" as const) : ("user" as const),
    }));
  }

  async createLabel(name: string): Promise<Label> {
    await this.imap.mailboxCreate(name);
    return { id: name, name, type: "user" };
  }

  async deleteLabel(labelId: string): Promise<void> {
    await this.imap.mailboxDelete(labelId);
  }

  async modifyLabels(messageId: string, add: string[], remove: string[]): Promise<void> {
    const { addFlags, removeFlags } = resolveImapFlags(add, remove);
    const { uid, lock } = await this.lockMessage(messageId);
    try {
      if (addFlags.length) await this.imap.messageFlagsAdd(uid, addFlags, { uid: true });
      if (removeFlags.length) await this.imap.messageFlagsRemove(uid, removeFlags, { uid: true });
    } finally {
      lock.release();
    }
  }

  async batchModifyLabels(messageIds: string[], add: string[], remove: string[]): Promise<void> {
    for (const id of messageIds) {
      await this.modifyLabels(id, add, remove);
    }
  }

  // Only draft and forward preparation need a bounded in-memory copy.
  async downloadAttachment(messageId: string, attachmentId: string, limit?: number) {
    return this.readAttachment(messageId, attachmentId, limit ?? MAX_ATTACHMENT_BYTES, async (info, chunks) => {
      const parts: Buffer[] = [];
      for await (const chunk of chunks) parts.push(chunk);
      return { ...info, data: Buffer.concat(parts) };
    }).catch(error => {
      if (limit !== undefined && error instanceof DownloadLimitError)
        throw new AttachmentLimitError(limit);
      throw error;
    });
  }

  async streamAttachment<T>(messageId: string, attachmentId: string,
    consume: (info: DownloadPart, chunks: AsyncIterable<Buffer>) => Promise<T>, signal?: AbortSignal) {
    return this.readAttachment(messageId, attachmentId, MAX_DOWNLOAD_BYTES, consume, signal);
  }

  private async readAttachment<T>(messageId: string, attachmentId: string, limit: number,
    consume: (info: DownloadPart, chunks: AsyncIterable<Buffer>) => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { folder, uid, lock } = await this.lockMessage(messageId);
    try {
      const meta = await this.imap.fetchOne(uid, { bodyStructure: true, uid: true }, { uid: true });
      if (!meta) throw new Error("Message no longer available. Search the folder again.");
      const candidates = collectAttachmentNodes(meta.bodyStructure);
      const byName = candidates.filter(n => attachmentFilename(n) === attachmentId);
      const byPart = candidates.find(n => n.part === attachmentId);
      if (!byPart && byName.length > 1) throw new Error("Multiple attachments share that filename. Use the MIME part ID from read_email.");
      const node = byPart ?? byName[0];
      if (!node) {
        const available = candidates.map(n => attachmentFilename(n) ?? n.part).join(", ") || "(none)";
        throw new Error(`Attachment "${attachmentId}" not found. Available: ${available}`);
      }
      const size = node.size;
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("Missing or excessive encoded attachment size.");
      if (size > 4 * limit) {
        throw new DownloadLimitError("Attachment has excessive encoded size. Limit: " + limit / 1048576 + " MiB.");
      }
      const encoding = (node.encoding ?? "7bit").toLowerCase();
      if (!["base64", "quoted-printable", "7bit", "8bit", "binary"].includes(encoding)) {
        throw new Error("Unsupported attachment transfer encoding.");
      }
      if (!["base64", "quoted-printable"].includes(encoding) && size > limit) {
        throw new DownloadLimitError("Attachment exceeds the " + limit / 1048576 + " MiB limit.");
      }
      const bytes = fetchAttachmentBody(this.imap, uid, node.part, size, signal);
      return await consume({
        filename: attachmentFilename(node) || `attachment-${node.part}`,
        mimeType: nodeMimeType(node) || "application/octet-stream",
        partId: node.part as string, messageKey: this.messageId(folder, uid),
      }, decodeAttachment(bytes, encoding, limit));
    } finally {
      lock.release();
    }
  }

  async inboxSummary(): Promise<{ total: number; unread: number; recent: EmailSummary[] }> {
    const lock = await this.imap.getMailboxLock("INBOX");
    try {
      const status = (this.imap as any).mailbox;
      const total = status?.exists ?? 0;
      // mailbox.unseen is populated by imapflow at SELECT time and never
      // refreshed — marking messages read/unread, IDLE updates, and concurrent
      // changes from other clients don't touch it. Count fresh via SEARCH
      // against the locked mailbox instead. (Using SEARCH rather than STATUS
      // because RFC 3501 §6.3.10 says STATUS SHOULD NOT be used on the
      // currently-selected mailbox, and we're already inside a lock here.)
      const unseenUids = (await this.imap.search({ seen: false }, { uid: true })) || [];
      const unread = unseenUids.length;
      const uids = await this.listRecentUids(5);
      if (uids.length === 0) return { total, unread, recent: [] };

      const messages = await this.imap.fetchAll(uids, {
        envelope: true, flags: true, bodyStructure: true, uid: true, headers: ["authentication-results"],
      }, { uid: true });
      const recent: EmailSummary[] = messages.map((msg: any) => ({
        id: this.messageId("INBOX", msg.uid),
        from: formatAddress(msg.envelope?.from?.[0]),
        to: formatAddresses(msg.envelope?.to),
        subject: msg.envelope?.subject ?? "",
        snippet: "",
        date: msg.envelope?.date?.toISOString() ?? "",
        labels: [],
        hasAttachments: collectAttachmentNodes(msg.bodyStructure).length > 0,
        auth: { authenticationResults: parseAuthResults(msg.headers) },
      }));
      return { total, unread, recent };
    } finally {
      lock.release();
    }
  }

  async markRead(messageId: string, read: boolean): Promise<void> {
    if (this.preset === "fudan-mail" && read !== true) {
      throw new Error("This mailbox only supports marking messages as read.");
    }
    const { uid, lock } = await this.lockMessage(messageId);
    try {
      const validity = this.mailboxValidity();
      const stored = read
        ? await this.imap.messageFlagsAdd(uid, ["\\Seen"], { uid: true })
        : await this.imap.messageFlagsRemove(uid, ["\\Seen"], { uid: true });
      if (!stored) throw new Error("The IMAP server did not confirm the read flag update. Check this message's current status.");
      if (this.mailboxValidity() !== validity) throw new Error("Mailbox UIDVALIDITY changed during STORE. Refresh this message's status.");
      const flags = await readUidFlags(this.imap, [uid]);
      if (flags.get(uid) !== read) {
        throw new Error("Could not verify the read flag on this message. Refresh its status.");
      }
    } finally {
      lock.release();
    }
  }

  async starMessage(messageId: string, starred: boolean): Promise<void> {
    const { uid, lock } = await this.lockMessage(messageId);
    try {
      if (starred) await this.imap.messageFlagsAdd(uid, ["\\Flagged"], { uid: true });
      else await this.imap.messageFlagsRemove(uid, ["\\Flagged"], { uid: true });
    } finally {
      lock.release();
    }
  }

  async archiveMessage(messageId: string): Promise<void> {
    const archive = await this.findSpecialFolder("\\Archive");
    const { uid, lock } = await this.lockMessage(messageId);
    try {
      await this.imap.messageMove(uid, archive, { uid: true });
    } finally {
      lock.release();
    }
  }

  async listDrafts(maxResults: number = 20): Promise<DraftSummary[]> {
    const drafts = await this.findSpecialFolder("\\Drafts");
    const lock = await this.imap.getMailboxLock(drafts);
    try {
      const validity = this.mailboxValidity();
      const uids = await this.listRecentUids(maxResults);
      if (uids.length === 0) return [];
      const messages = await this.imap.fetchAll(uids, {
        envelope: true, uid: true, internalDate: true, headers: true,
      }, { uid: true });
      const summaries: DraftSummary[] = [];
      for (const msg of messages) {
        if (!msg.envelope || !uids.includes(msg.uid)) continue;
        const { to } = msg.headers ? draftRecipients(msg.headers) : await this.readDraftRecipients(msg.uid);
        summaries.push({
          id: this.messageId(drafts, msg.uid, true), subject: msg.envelope.subject ?? "", to, snippet: "",
          updatedAt: isoTime(msg.internalDate ?? msg.envelope.date) || "",
        });
      }
      if (this.mailboxValidity() !== validity) throw new Error("Mailbox UIDVALIDITY changed while listing drafts.");
      return summaries;
    } finally {
      lock.release();
    }
  }

  // IMAP SEARCH FROM/TO is a substring match (RFC 3501), so the candidates
  // are narrowed first and then held to an exact address on the envelope.
  async hasCorrespondedWith(address: string): Promise<boolean> {
    const lock = await this.imap.getMailboxLock("INBOX");
    try {
      const uids = (await this.imap.search({ or: [{ from: address }, { to: address }] }, { uid: true })) || [];
      const recent = uids.slice(-CORRESPONDENCE_MATCH_LIMIT);
      if (recent.length === 0) return false;
      const messages = await this.imap.fetchAll(recent, { envelope: true, uid: true }, { uid: true });
      const needle = address.toLowerCase();
      return messages.some((msg: any) => envelopeAddresses(msg.envelope).includes(needle));
    } finally {
      lock.release();
    }
  }

  private async readDraftRecipients(uid: number) {
    const validity = this.mailboxValidity();
    const msg = await this.imap.fetchOne(uid, { uid: true, headers: true }, { uid: true });
    if (!msg || msg.uid !== uid || !msg.headers || this.mailboxValidity() !== validity) {
      throw new Error("Could not verify the draft recipient headers. Reopen the draft.");
    }
    return draftRecipients(msg.headers);
  }

  async getDraftRecipients(draftId: string): Promise<string[]> {
    const { uid, lock } = await this.lockMessage(draftId, true);
    try {
      const { to, cc, bcc } = await this.readDraftRecipients(uid);
      return [...to, ...cc, ...bcc];
    } finally {
      lock.release();
    }
  }

  async draftFingerprint(draftId: string): Promise<string> {
    return createHash("sha256").update(await this.readDraftSource(draftId)).digest("hex");
  }

  async submitPrepared(message: PreparedDelivery): Promise<SmtpResult> {
    if (!this.smtp) throw new Error("SMTP is disabled for this mailbox.");
    imapSender(this.email, this.selfAliases, message.envelope.from);
    return sendPrepared(this.smtp, message);
  }

  async inspectArchive(identity: ArchiveIdentity, handle?: string) {
    const sent = await this.findSpecialFolder("\\Sent");
    if (handle === undefined) return inspectSentArchive(this.imap, sent, identity);
    if (!handle.startsWith("imap-")) throw new Error("A scoped Sent message handle is required.");
    const candidate = decodeImapId(handle, this.accountKey ?? this.email, false);
    if (candidate.folder !== sent || !candidate.uidValidity) throw new Error("Candidate is outside Sent.");
    return inspectSentArchive(this.imap, sent, identity, {uid:candidate.uid,uidValidity:candidate.uidValidity});
  }

  async archiveDelivery(message: PreparedDelivery, mode: "server" | "append"): Promise<boolean> {
    const sent = await this.findSpecialFolder("\\Sent");
    return archiveSentCopy(this.imap, sent, message, mode);
  }

  async sendDraft(draftId: string): Promise<string> {
    const raw = await this.readDraftSource(draftId);
    const { to, cc, bcc } = draftRecipients(raw);
    const draft = await this.readMessage(draftId);
    const prepared = prepareDelivery(raw, imapSender(this.email, this.selfAliases, draft.from || undefined), [...to, ...cc, ...bcc], this.preset);
    const result = await this.submitPrepared(prepared);
    if (result.status !== "accepted" && result.status !== "partial") throw new Error(`SMTP ${result.status}`);
    await this.removeDraftVersion(draftId);
    return prepared.messageId;
  }

  async countUnreadByLabel(): Promise<UnreadCount[]> {
    const folders = ((await this.imap.list()) as any[])
      .filter((f) => !f.flags?.has?.("\\Noselect"));
    // Sequential STATUS round-trips on accounts with many folders pushed this past
    // MCP timeouts. IMAP servers tolerate small concurrency for STATUS commands.
    const CONCURRENCY = 8;
    const results: (UnreadCount | null)[] = new Array(folders.length).fill(null);
    let cursor = 0;
    const self = this;
    async function worker() {
      while (true) {
        const i = cursor++;
        if (i >= folders.length) return;
        const f = folders[i];
        try {
          const status = await (self.imap as any).status(f.path, { unseen: true });
          const unseen = status?.unseen ?? 0;
          if (unseen > 0) results[i] = { labelId: f.path, name: f.path, unread: unseen };
        } catch {
          // skip folders we can't STATUS
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, folders.length) }, () => worker()));
    return (results.filter(Boolean) as UnreadCount[]).sort((a, b) => b.unread - a.unread);
  }

  async exportMessage(messageId: string): Promise<ExportedMessage> {
    const { uid, lock } = await this.lockMessage(messageId);
    try {
      const msg: any = await this.imap.fetchOne(uid, { source: true, uid: true }, { uid: true });
      if (!msg || !msg.source) throw new Error(`Message ${messageId} not found`);
      return {
        filename: `${uid}.eml`,
        data: msg.source,
        mimeType: "message/rfc822",
      };
    } finally {
      lock.release();
    }
  }

  async messagesSince(since: string, folder: string = "INBOX", maxResults: number = 50): Promise<EmailSummary[]> {
    const date = new Date(since);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid since timestamp: ${since}`);
    const lock = await this.imap.getMailboxLock(folder);
    try {
      // Same UID/seq mismatch as searchByText: search() returns seq nums by
      // default, fetchAll then treats them as UIDs. Pass { uid: true } at
      // both call sites so the pipeline is UID-based end to end.
      const uids = (await this.imap.search({ since: date }, { uid: true })) || [];
      const limited = uids.slice(-maxResults).reverse();
      if (limited.length === 0) return [];
      const messages = await this.imap.fetchAll(limited, {
        envelope: true, flags: true, bodyStructure: true, uid: true, headers: ["authentication-results"],
      }, { uid: true });
      return messages.map((msg: any) => ({
        id: this.messageId(folder, msg.uid),
        from: formatAddress(msg.envelope?.from?.[0]),
        to: formatAddresses(msg.envelope?.to),
        subject: msg.envelope?.subject ?? "",
        snippet: "",
        date: msg.envelope?.date?.toISOString() ?? "",
        labels: [],
        hasAttachments: collectAttachmentNodes(msg.bodyStructure).length > 0,
        auth: { authenticationResults: parseAuthResults(msg.headers) },
      }));
    } finally {
      lock.release();
    }
  }
}

function toNodemailerAttachments(atts: Attachment[] | undefined) {
  if (!atts || atts.length === 0) return undefined;
  return atts.map((a) => ({
    filename: a.filename,
    content: a.data,
    contentType: a.mimeType,
  }));
}

function extractImapAttachments(bodyStructure: any): AttachmentInfo[] {
  return collectAttachmentNodes(bodyStructure).map((node) => ({
    id: node.part ?? "",
    cid: /^image\/(png|jpeg|gif|webp)$/i.test(nodeMimeType(node)) && /^<?[\w.@+-]{1,200}>?$/.test(node.id ?? "")
      ? node.id.replace(/[<>]/g,"") : undefined,
    filename: attachmentFilename(node) ?? "",
    mimeType: nodeMimeType(node) || "application/octet-stream",
    size: node.size ?? 0,
  }));
}
