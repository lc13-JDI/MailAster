import type { FetchMessageObject } from "imapflow";

interface HeaderRow {
  seq: number;
  uid: number;
  flags: Set<string>;
  headers: Buffer;
}

// ImapFlow 1.3.2 returns one object per untagged FETCH response. A server
// may report FLAGS separately from UID and BODY[HEADER.FIELDS ...]. Only
// combine complementary observations at the same stable sequence position.
export function mergeHeaderPage(rows: FetchMessageObject[], start: number, end: number): HeaderRow[] {
  const invalid = "Incomplete or conflicting IMAP header page. Retry the mailbox check.";
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) throw new Error(invalid);
  const bySeq = new Map<number, Partial<HeaderRow>>();
  const completeRows = new Set<number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq) || row.seq < start || row.seq > end ||
      (row.uid === undefined && row.flags === undefined && row.headers === undefined)) throw new Error(invalid);
    const merged = bySeq.get(row.seq) ?? {};
    if (row.uid !== undefined) {
      if (!Number.isInteger(row.uid) || row.uid < 1 || row.uid > 0xffffffff || (merged.uid !== undefined && row.uid !== merged.uid)) {
        throw new Error(invalid);
      }
      merged.uid = row.uid;
    }
    const flags = row.flags;
    if (flags !== undefined) {
      if (!(flags instanceof Set) || (merged.flags && (merged.flags.size !== flags.size ||
        [...merged.flags].some(flag => !flags.has(flag))))) throw new Error(invalid);
      merged.flags = flags;
    }
    if (row.headers !== undefined) {
      if (!Buffer.isBuffer(row.headers) || (merged.headers && !merged.headers.equals(row.headers))) throw new Error(invalid);
      merged.headers = row.headers;
    }
    if (row.uid !== undefined && row.flags && row.headers) {
      if (completeRows.has(row.seq)) throw new Error(invalid);
      completeRows.add(row.seq);
    }
    bySeq.set(row.seq, merged);
  }

  const result: HeaderRow[] = [];
  for (let seq = end; seq >= start; seq--) {
    const merged = bySeq.get(seq);
    if (!merged?.uid || !merged.flags || !merged.headers) throw new Error(invalid);
    result.push({ seq, uid: merged.uid, flags: merged.flags, headers: merged.headers });
  }
  return result;
}
