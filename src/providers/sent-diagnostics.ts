import type { FetchMessageObject, ImapFlow } from "imapflow";
import { fetchUidRows } from "./imap-flags.js";
import { openReadOnlySentSnapshot, scanSentArchive } from "./sent-archive.js";

export type ArchiveIdentity = { messageId: string; archiveId?: string; raw?: Buffer };
type Candidate = { uid: number; uidValidity: string };

function relation(values: string[], expected?: string) {
  if (values.length === 0) return "absent";
  if (values.length > 1) return "multiple";
  if (!expected) return "present-unverified";
  return values[0] === expected ? "same" : "different";
}

// Keep duplicate fields and literal values local; report only counts and comparisons.
function headerFields(bytes: Buffer, expected: ArchiveIdentity, full: boolean) {
  const lines = bytes.toString("latin1").replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/);
  const complete = lines.length >= 2 && lines.at(-1) === "" && lines.at(-2) === "" &&
    lines.slice(0,-2).every(line => /^[!-9;-~]+:/.test(line)) && (!full || lines.length > 2);
  function values(name: string) {
    return lines.filter(line => line.slice(0,name.length+1).toLowerCase() === name + ":")
      .map(line => line.slice(name.length+1).replace(/^[ \t]+|[ \t]+$/g, ""));
  }
  const ids = values("message-id"), markers = values("x-mailaster-delivery-id");
  return { complete, messageIds:ids.length, messageId:relation(ids,expected.messageId),
    markers:markers.length, marker:relation(markers,expected.archiveId) };
}

function oneHeader(rows: FetchMessageObject[], uid: number) {
  const selected = rows.filter(row => row.uid === uid && Buffer.isBuffer(row.headers));
  return selected.length === 1 ? selected[0].headers : undefined;
}

async function inspectCandidate(imap: ImapFlow, sent: string, expected: ArchiveIdentity, candidate: Candidate) {
  const lock = await imap.getMailboxLock(sent,{readOnly:true});
  let changed = false;
  const invalidate = () => { changed = true; };
  try {
    let box;
    try { box = await openReadOnlySentSnapshot(imap,sent); }
    catch { return {result:"selection-unavailable"} as const; }
    imap.on("expunge",invalidate);
    imap.on("exists",invalidate);
    imap.on("flags",invalidate);
    if (String(box.uidValidity) !== candidate.uidValidity) return {result:"generation-changed"} as const;
    const { uidNext, exists } = box;
    // Two UID FETCH requests express the two different wire sections. Never
    // reconstruct a raw header from its ENVELOPE or HEADER.FIELDS projection.
    const changedSnapshot = () => changed || imap.mailbox !== box || String(box.uidValidity) !== candidate.uidValidity ||
      box.exists !== exists || !!(uidNext ? box.uidNext !== uidNext : box.uidNext && box.uidNext !== candidate.uid+1);
    let full, subset;
    try {
      full = await fetchUidRows(imap,[candidate.uid],{headers:true,envelope:true});
      subset = await fetchUidRows(imap,[candidate.uid],{headers:["message-id","x-mailaster-delivery-id"]});
    } catch {
      return {result:changedSnapshot() ? "snapshot-changed" : "fetch-unavailable"} as const;
    }
    if (changedSnapshot()) return {result:"snapshot-changed"} as const;
    const raw = oneHeader(full.rows,candidate.uid), projected = oneHeader(subset.rows,candidate.uid);
    if (!full.rows.some(row => row.uid === candidate.uid) || !subset.rows.some(row => row.uid === candidate.uid)) {
      return {result:"uid-unconfirmed"} as const;
    }
    const all = [...full.rows,...subset.rows];
    const sequences = new Set(all.filter(row => row.uid === candidate.uid).map(row => row.seq));
    const [sequence] = sequences;
    if (sequences.size !== 1 || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > exists ||
        all.some(row => row.seq === sequence && row.uid !== undefined && row.uid !== candidate.uid)) {
      return {result:"uid-inconsistent"} as const;
    }
    const envelopes = full.rows.filter(row => row.uid === candidate.uid && row.envelope);
    const messageId = envelopes.length === 1 ? envelopes[0].envelope!.messageId : undefined;
    const first = full.flags.get(candidate.uid), second = subset.flags.get(candidate.uid);
    const flags = first && second ? (first.has("\\deleted") !== second.has("\\deleted") ? "changed" :
      first.has("\\deleted") ? "deleted" : "active") : "unavailable";
    return {result:"observed",flags,raw:raw ? headerFields(raw,expected,true) : "unavailable",
      projected:projected ? headerFields(projected,expected,false) : "unavailable",
      envelope:envelopes.length === 1 ? relation(messageId ? [messageId] : [],expected.messageId) : "unavailable"} as const;
  } finally {
    imap.off("expunge",invalidate);
    imap.off("exists",invalidate);
    imap.off("flags",invalidate);
    lock.release();
  }
}

export async function inspectSentArchive(imap: ImapFlow, sent: string, expected: ArchiveIdentity, candidate?: Candidate) {
  const scan = await scanSentArchive(imap,sent,expected);
  if (!candidate || scan.stage === "identity") return { scan };
  try {
    // The candidate is separately selected. Its result cannot change the scan verdict.
    return { scan, candidateSnapshot:"separate" as const, candidate:await inspectCandidate(imap,sent,expected,candidate) };
  } catch {
    return { scan, candidateSnapshot:"separate" as const, candidate:{result:"fetch-unavailable" as const} };
  }
}

export type SentArchiveReport = Awaited<ReturnType<typeof inspectSentArchive>>;
