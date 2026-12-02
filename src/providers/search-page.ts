import { createHash } from "node:crypto";
import type { ImapFlow, FetchMessageObject } from "imapflow";
import type { EmailSummary } from "./interface.js";
import { readUidFlags } from "./imap-flags.js";

export interface SearchFilters {
  folder?: string; query?: string; subject?: string; sender?: string;
  since?: string; before?: string; cursor?: string; limit?: number;
}
export interface SearchPage {
  messages: EmailSummary[];
  scanned: number;
  uidRange?: [number, number];
  next?: string;
  headersOnly: boolean;
}

function instant(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) throw new Error("Use an ISO date or an ISO time with timezone.");
  const day = new Date(value.slice(0,10));
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !Number.isFinite(day.valueOf()) || day.toISOString().slice(0,10) !== value.slice(0,10)) throw new Error("Invalid search date.");
  return time;
}

// Bound both the server text query and the decoded header scan to one mailbox
// window. Resume from a UID, since sequence numbers can change after EXPUNGE.
export async function searchMailboxPage(imap: ImapFlow, account: string, filter: SearchFilters,
  summarize: (folder: string, row: FetchMessageObject) => EmailSummary): Promise<SearchPage> {
  const { folder = "INBOX", limit = 20, query = "", subject = "", sender = "" } = filter;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("max_results must be 1–100.");
  const since = instant(filter.since, -Infinity), before = instant(filter.before, Infinity);
  if (since >= before) throw new Error("since must precede before.");
  const output: SearchPage = { messages: [], scanned: 0, headersOnly: false };
  const lock = await imap.getMailboxLock(folder);
  try {
    const box = imap.mailbox;
    if (!box || !box.uidValidity) throw new Error("Mailbox could not be selected.");
    const validity = box.uidValidity;
    const checkValidity = () => {
      if (imap.mailbox !== box || box.uidValidity !== validity) throw new Error("Mailbox UIDVALIDITY changed. Restart this search.");
    };
    const scope = createHash("sha256").update(JSON.stringify([account,folder,validity.toString(),query,subject,sender,filter.since,filter.before])).digest("base64url");
    let end = box.exists;
    let anchor = Infinity;
    if (filter.cursor) {
      const [hash, uid, extra] = filter.cursor.split(".");
      if (extra !== undefined || hash !== scope || !/^[1-9]\d{0,9}$/.test(uid)) throw new Error("Invalid or expired search cursor. Restart this search.");
      anchor = Number(uid);
      const row = await imap.fetchOne(anchor, { uid: true }, { uid: true });
      checkValidity();
      if (!row || row.uid !== anchor) throw new Error("Search cursor message moved. Restart this search.");
      end = row.seq - 1;
    }
    if (end < 1) return output;
    const range = `${Math.max(1, end - 199)}:${end}`;
    const term = query.trim() === "*" ? "" : query.trim().toLowerCase();
    let matches = new Set<number>();
    if (term) {
      try {
        const result = await imap.search({ seq: range, or: [{ subject: query }, { body: query }] }, { uid: true });
        matches = new Set(result || []);
      } catch (err) {
        if (!/[^\x00-\x7f]/.test(query) || !(err as {responseStatus?: string}).responseStatus) throw err;
        output.headersOnly = true;
      }
    }
    const fetched = await imap.fetchAll(range, { uid: true, internalDate: true, envelope: true, bodyStructure: true, headers: ["authentication-results"] });
    checkValidity();
    // Unsolicited FLAGS can arrive between the requested envelopes.
    const rows = fetched.filter(row => Number.isInteger(row.uid) && row.uid > 0 && row.uid <= 0xffffffff && row.envelope);
    const matched = new Map<number, EmailSummary>();
    rows.sort((a,b) => b.uid - a.uid);
    for (const row of rows) {
      if (row.uid >= anchor) continue;
      const item = summarize(folder, row);
      const title = item.subject.toLowerCase(), from = item.from.toLowerCase();
      const received = row.internalDate ? new Date(row.internalDate).valueOf() : NaN;
      output.scanned++;
      output.uidRange = [row.uid, output.uidRange?.[1] ?? row.uid];
      output.next = row.seq > 1 ? `${scope}.${row.uid}` : undefined;
      if ((filter.since || filter.before) && !(received >= since && received < before)) continue;
      if (!title.includes(subject.toLowerCase()) || !from.includes(sender.toLowerCase())) continue;
      if (term && !matches.has(row.uid) && !title.includes(term) && !from.includes(term)) continue;
      output.messages.push(item);
      matched.set(row.uid, item);
      if (output.messages.length === limit) break;
    }
    if (matched.size) {
      // Some IMAP servers split FLAGS from sequence-number envelope FETCHes.
      // Request flags only for the returned UIDs and bind each answer by UID.
      const flags = await readUidFlags(imap, [...matched.keys()]);
      checkValidity();
      for (const [uid, item] of matched) item.isRead = flags.get(uid);
    }
    return output;
  } finally { lock.release(); }
}
