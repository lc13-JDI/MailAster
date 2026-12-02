import type { EmailMessage } from "./interface.js";
import { stripInvisibleChars } from "../security/sanitize.js";
import libmime from "libmime";

/**
 * Return `subject` with an `Re: ` prefix added unless one already exists.
 * Matches `Re:`, `RE:`, `re:`, `Re :` etc. — but not non-reply strings like
 * "Are: the books ready" where `includes("Re:")` would give a false positive.
 */
export function ensureReplyPrefix(subject: string): string {
  return /^\s*re\s*:/i.test(subject) ? subject : `Re: ${subject}`;
}

/**
 * Return `subject` with a `Fwd: ` prefix added unless one already exists.
 * Accepts the common variants `Fwd:`, `Fw:`, `FWD:`, case-insensitive.
 */
export function ensureForwardPrefix(subject: string): string {
  return /^\s*fwd?\s*:/i.test(subject) ? subject : `Fwd: ${subject}`;
}

/**
 * Pull the bare addr-spec out of a header value, so `Name <user@example.com>` and
 * `user@example.com` both compare equal. Lowercased because mail domains are
 * case-insensitive and alias lists are matched by equality.
 */
export function extractAddress(raw: string): string {
  const angled = raw.match(/<([^>]*)>/);
  return (angled ? angled[1] : raw).trim().toLowerCase();
}

const ADDR_SPEC = /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:.]+$/;

// Reduces a header value to one bare lowercase address, or to null when a
// parser could read it two ways: several addresses, a display name carrying
// its own angle brackets or @, invisible or control characters, or no usable
// address at all. Used wherever an address feeds a guard decision, so every
// ambiguity lands on the safe side.
export function strictAddress(raw: string): string | null {
  const { text, removed } = stripInvisibleChars(raw);
  if (removed > 0 || /[\u0000-\u001f\u007f]/.test(text)) return null;
  const parts = splitAddressList(text);
  if (parts.length !== 1) return null;
  const part = parts[0];
  const angled = [...part.matchAll(/<([^<>]*)>/g)];
  if (angled.length > 1) return null;
  let address = part.trim();
  if (angled.length === 1) {
    const match = angled[0];
    address = match[1].trim();
    const display = part.slice(0, match.index) + part.slice(match.index! + match[0].length);
    if (/[<>@]/.test(display)) return null;
  }
  if (!ADDR_SPEC.test(address)) return null;
  return address.toLowerCase();
}

export type DraftRecipients = Pick<EmailMessage, "to" | "cc" | "bcc">;
const recipientFields = ["to", "cc", "bcc"] as const;

/** The full RFC header block, from BODY.PEEK[HEADER] or the exact frozen MIME. */
export function draftRecipients(source: Buffer): DraftRecipients {
  const invalid = "Cannot verify the draft's MIME recipient headers. Reopen the draft.";
  const crlf = source.indexOf("\r\n\r\n"), lf = source.indexOf("\n\n");
  const end = crlf < 0 ? lf : lf < 0 ? crlf : Math.min(crlf, lf);
  if (end <= 0) throw new Error(invalid);
  const headers = source.toString("utf8", 0, end).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const result: DraftRecipients = { to: [], cc: [], bcc: [] };
  const seen = new Set<string>();
  for (const header of headers) {
    const field = /^([!-9;-~]+):(.*)$/.exec(header);
    if (!field) throw new Error(invalid);
    const key = field[1].toLowerCase();
    if (key !== "to" && key !== "cc" && key !== "bcc") continue;
    if (seen.has(key)) throw new Error("Multiple " + field[1] + " headers. Reopen and correct the draft.");
    seen.add(key);
    const value = field[2].trim();
    if (!value || /^[A-Za-z0-9 _-]+:\s*;$/.test(value)) continue; // e.g. Undisclosed recipients:;
    const mailboxes = splitAddressList(value);
    if (!mailboxes.length) throw new Error(invalid);
    for (const mailbox of mailboxes) {
      const address = strictAddress(mailbox);
      if (!address || /[\uFFFD]/.test(mailbox)) throw new Error(invalid);
      if (!mailbox.includes("<")) { result[key].push(mailbox); continue; }
      const match = /^(.*?)\s*<([^<>]+)>$/.exec(mailbox);
      if (!match || strictAddress(match[2]) !== address) throw new Error(invalid);
      const name = libmime.decodeWords(match[1].trim().replace(/^"((?:[^"\\]|\\.)*)"$/, "$1").replace(/\\(["\\])/g, "$1"));
      if (!name) result[key].push(match[2]);
      else {
        const display = /[,;:"\\]/.test(name) ? JSON.stringify(name) : name;
        const rendered = display + " <" + match[2] + ">";
        if (strictAddress(rendered) !== address) throw new Error(invalid);
        result[key].push(rendered);
      }
    }
  }
  return result;
}

export function checkDraftRecipients(source: Buffer, reviewed: DraftRecipients): void {
  const stored = draftRecipients(source);
  for (const field of recipientFields) {
    const values = stored[field];
    if (values.length !== reviewed[field].length || values.some((address, i) => address !== reviewed[field][i])) {
      throw new Error("The draft MIME has different recipients than the reviewed To, Cc or Bcc. Reopen the draft.");
    }
  }
}

/** Resolve the visible sender against the account's locally configured identities. */
export function imapSender(email: string, aliases: string[] = [], requested?: string): string {
  const value = requested ?? email;
  const address = strictAddress(value);
  if (!address || ![email, ...aliases].some((own) => strictAddress(own) === address)) {
    throw new Error("The From address must match the bound mailbox or one of its locally configured send-as aliases.");
  }
  return value;
}

/**
 * Split a header value like `"Smith, John" <j@x>, Other <o@y>` into the
 * individual address strings. Commas inside double-quoted display names or
 * inside angle brackets are preserved.
 */
export function splitAddressList(raw: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inQuotes = false;
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && inQuotes && i + 1 < raw.length) {
      buf += ch + raw[i + 1];
      i++;
      continue;
    }
    if (ch === '"') { inQuotes = !inQuotes; buf += ch; continue; }
    if (!inQuotes) {
      if (ch === "<") depth++;
      else if (ch === ">") depth = Math.max(0, depth - 1);
    }
    if (!inQuotes && depth === 0 && ch === ",") {
      const trimmed = buf.trim();
      if (trimmed) out.push(trimmed);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const trimmed = buf.trim();
  if (trimmed) out.push(trimmed);
  return out;
}

function uniqueRecipients(to: string[], cc: string[], self: string[]): { to: string[]; cc: string[] } {
  const own = new Set(self.map((a) => extractAddress(a)));
  const seen = new Set<string>();
  const keep = (list: string[]) => list.filter((a) => {
    const key = extractAddress(a);
    if (!key || own.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { to: keep(to), cc: keep(cc) };
}

export function replyAllRecipients(replyAddress: string, to: string[], cc: string[], self: string[]) {
  const recipients = uniqueRecipients([replyAddress, ...to], cc, self);
  if (!recipients.to.length) recipients.to = [replyAddress];
  return recipients;
}

/** Resolve each address before applying guards, composing MIME or freezing the approval request. */
export function replyRecipients(message: EmailMessage, replyAll: boolean, self: string[]) {
  const targets = message.replyToAddresses?.length ? message.replyToAddresses
    : message.replyTo ? splitAddressList(message.replyTo) : [message.from];
  const to = replyAll ? [...targets, ...message.to] : targets;
  const cc = replyAll ? message.cc : [];
  if ([...to, ...cc].some(address => !strictAddress(address))) {
    throw new Error("Ambiguous or unsupported reply address. Review the source and compose a new message.");
  }
  return uniqueRecipients(to, cc, replyAll ? self : []);
}
