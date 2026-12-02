import type { FetchMessageObject, ImapFlow } from "imapflow";
import type { PreparedDelivery } from "./delivery.js";
import { mergeHeaderPage } from "./imap-header-page.js";

const incomplete = "Could not verify the Sent folder completely. Retry archive verification.";

type SentIdentity = Pick<PreparedDelivery, "messageId" | "archiveId"> & { raw?: Buffer };
type ScanProgress = { stage: "identity" | "selection" | "search" | "headers" | "snapshot"; pages: number; matches: number };
export type SentArchiveScan = ScanProgress & { result: "matched" | "missing" | "conflict" | "incomplete" };
class ConflictingSentId extends Error {}
const messageIdField = /^<[^<>\s@\x00-\x1f\x7f]+@[^<>\s@\x00-\x1f\x7f]+>$/;

function frozenHeaders(raw: Buffer) {
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) throw new Error(incomplete);
  return raw.toString("latin1", 0, end).split(/\r\n(?![ \t])/);
}

function confirmedArchiveId(message: SentIdentity): string | undefined {
  // A pre-marker receipt can contain a custom header supplied by an old draft.
  // Only use an ID recorded at submission and present in the same frozen MIME.
  const id = message.archiveId;
  if (id === undefined) return undefined;
  if (!message.raw) throw new Error(incomplete);
  if (!message.messageId.endsWith("@qq.com>") || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new Error(incomplete);
  const headers = frozenHeaders(message.raw);
  const markers = headers.filter(line => /^x-mailaster-delivery-id:/i.test(line));
  if (markers.length !== 1 || markers[0] !== "X-MailAster-Delivery-ID: " + id) throw new Error(incomplete);
  return id;
}

function matchesSentRow(row: FetchMessageObject, messageId: string, archiveId?: string): boolean {
  if (!row.flags || !Buffer.isBuffer(row.headers)) throw new Error(incomplete);
  const header = row.headers.toString("latin1");
  // Check the header/body boundary before unfolding any lines. A truncated
  // header or unexpected body cannot establish that an identifier is absent.
  const boundary = /\r?\n\r?\n/.exec(header);
  if (!boundary || boundary.index + boundary[0].length !== header.length || !/^[!-9;-~]+:/m.test(header)) throw new Error(incomplete);
  const lines = header.slice(0, boundary.index).replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  if ([...row.flags].some(flag => flag.toLowerCase() === "\\deleted")) return false;
  const ids: string[] = [];
  const markers: string[] = [];
  for (const line of lines) {
    const field = /^message-id:([^\r\n]*)$/i.exec(line);
    if (field) ids.push(field[1].trim());
    const marker = /^x-mailaster-delivery-id:([^\r\n]*)$/i.exec(line);
    if (marker) markers.push(marker[1].replace(/^[ \t]+|[ \t]+$/g, ""));
  }
  if (archiveId) {
    if (!markers.includes(archiveId) && !ids.includes(messageId)) return false;
    if (markers.length > 1 || (markers.length === 1 && markers[0] !== archiveId) || ids.length !== 1 || !messageIdField.test(ids[0])) {
      throw new ConflictingSentId("Conflicting identifiers in a possible Sent copy.");
    }
    return true;
  }
  if (!ids.includes(messageId)) return false;
  if (ids.length !== 1) throw new ConflictingSentId("Conflicting Message-ID fields in a possible Sent copy.");
  return true;
}

function sentSnapshot(imap: ImapFlow, sent: string) {
  const box = imap.mailbox;
  if (!box || box.path !== sent || !box.uidValidity || !Number.isSafeInteger(box.exists) || box.exists < 0) throw new Error(incomplete);
  return box;
}

/** Caller holds the Sent lock. EXAMINE may succeed without a tagged [READ-ONLY] code. */
export async function openReadOnlySentSnapshot(imap: ImapFlow, sent: string) {
  const previous = imap.mailbox;
  // Unlike lock acquisition, mailboxOpen always issues a new SELECT/EXAMINE.
  const opened = await imap.mailboxOpen(sent, { readOnly: true });
  if (opened === previous || opened !== imap.mailbox || opened.readOnly === false ||
      (previous && previous.path === sent && previous.uidValidity !== opened.uidValidity)) throw new Error(incomplete);
  return sentSnapshot(imap, sent);
}

async function checkSentCopy(imap: ImapFlow, sent: string, message: SentIdentity, append: Buffer | undefined, progress: ScanProgress) {
  const archiveId = confirmedArchiveId(message);
  // Some servers silently omit a present field or truncate HEADER.FIELDS. Read
  // the stored top-level header without its body; BODY.PEEK preserves Seen.
  const fields = { uid: true, flags: true, headers: true };
  const readOnly = append === undefined;
  progress.stage = "selection";
  const lock = await imap.getMailboxLock(sent, { readOnly });
  let changed = false;
  const invalidate = () => { changed = true; };
  try {
    const box = readOnly ? await openReadOnlySentSnapshot(imap, sent) : sentSnapshot(imap, sent);
    imap.on("exists", invalidate);
    imap.on("expunge", invalidate);
    imap.on("flags", invalidate);
    const { exists, uidValidity, uidNext } = box;
    let expectedNext = uidNext;
    const fetchHeaders = async (range: string | number, byUid = false) => {
      const rows = await imap.fetchAll(range, fields, { uid: byUid });
      // If SELECT did not supply UIDNEXT, ImapFlow fills its local estimate
      // from the UIDs it decodes. Only those observed UIDs explain a change.
      if (!uidNext) {
        for (const { uid } of rows) {
          if (Number.isInteger(uid) && uid > 0 && uid <= 0xffffffff) expectedNext = Math.max(expectedNext || 0, uid + 1);
        }
      }
      return rows;
    };
    const checkSnapshot = () => {
      if (changed || imap.mailbox !== box || box.uidValidity !== uidValidity || box.exists !== exists || box.uidNext !== expectedNext) {
        progress.stage = "snapshot";
        throw new Error(incomplete);
      }
    };

    // SEARCH HEADER is a hint. A substring hit or a negative result cannot
    // establish which exact delivery is present or authorize an APPEND.
    let indexed = false;
    if (!archiveId) {
      progress.stage = "search";
      try {
        const hits = await imap.search({ header: { "Message-ID": message.messageId } }, { uid: true });
        if (hits && hits.length === 1 && Number.isSafeInteger(hits[0]) && hits[0] > 0 && hits[0] <= 0xffffffff) {
          progress.stage = "headers";
          const parts = await fetchHeaders(hits[0], true);
          const seq = parts[0]?.seq;
          if (seq > 0 && seq <= exists) {
            const [row] = mergeHeaderPage(parts, seq, seq);
            indexed = row.uid === hits[0] && matchesSentRow(row, message.messageId);
          }
        }
      } catch { /* Verify from actual Sent headers below. */ }
    }
    checkSnapshot();
    if (indexed) { progress.matches = 1; return true; }

    let previousUid = Infinity;
    progress.stage = "headers";
    for (let end = exists; end > 0;) {
      const start = Math.max(1, end - 127);
      const parts = await fetchHeaders(`${start}:${end}`);
      const page = mergeHeaderPage(parts, start, end);
      progress.pages++;
      for (const row of page) {
        if (row.uid >= previousUid) throw new Error(incomplete);
        previousUid = row.uid;
        if (matchesSentRow(row, message.messageId, archiveId)) progress.matches++;
      }
      checkSnapshot();
      if (progress.matches && !archiveId) return true;
      if (progress.matches > 1) throw new ConflictingSentId("Multiple active Sent copies match this delivery.");
      end = start - 1;
    }
    if (progress.matches === 1) return true;
    if (append === undefined) return false;
    // Flush pending mailbox updates before acting on the proven absence.
    await imap.noop();
    checkSnapshot();
    if (!await imap.append(sent, append, ["\\Seen"])) throw new Error("Could not archive the accepted message.");
    return true;
  } finally {
    imap.off("flags", invalidate);
    imap.off("expunge", invalidate);
    imap.off("exists", invalidate);
    lock.release();
  }
}

export function archiveSentCopy(imap: ImapFlow, sent: string, message: PreparedDelivery, mode: "server" | "append") {
  return checkSentCopy(imap, sent, message, mode === "append" ? message.raw : undefined, { stage: "identity", pages: 0, matches: 0 });
}

export async function scanSentArchive(imap: ImapFlow, sent: string, message: SentIdentity): Promise<SentArchiveScan> {
  const progress: ScanProgress = { stage: "identity", pages: 0, matches: 0 };
  try {
    if (!messageIdField.test(message.messageId)) throw new Error(incomplete);
    if (message.raw) {
      const ids = frozenHeaders(message.raw).filter(line => /^message-id:/i.test(line));
      if (ids.length !== 1 || ids[0].slice("message-id:".length).trim() !== message.messageId) throw new Error(incomplete);
    }
    const matched = await checkSentCopy(imap, sent, message, undefined, progress);
    return { ...progress, result: matched ? "matched" : "missing" };
  } catch (error) {
    return { ...progress, result: error instanceof ConflictingSentId ? "conflict" : "incomplete" };
  }
}
