import type { FetchMessageObject, FetchQueryObject, ImapFlow } from "imapflow";

// One FETCH can include unrelated notifications or separate UID and FLAGS
// responses. A sequence number can join fragments only until an EXPUNGE.
export async function fetchUidRows(imap: ImapFlow, uids: number[], query: FetchQueryObject = {}) {
  const box = imap.mailbox;
  if (!box || !box.uidValidity) throw new Error("Mailbox UIDVALIDITY unavailable.");
  const validity = box.uidValidity;
  let renumbered = false;
  const invalidate = () => { renumbered = true; };
  imap.on("expunge", invalidate);
  let rows: FetchMessageObject[];
  try {
    rows = await imap.fetchAll(uids, { ...query, flags: true, uid: true }, { uid: true });
    if (imap.mailbox !== box || box.uidValidity !== validity) throw new Error("Mailbox UIDVALIDITY changed during FETCH.");
  } finally { imap.off("expunge", invalidate); }

  const bySeq = new Map<number, FetchMessageObject[]>();
  for (const row of rows) {
    const group = bySeq.get(row.seq);
    if (group) group.push(row);
    else bySeq.set(row.seq, [row]);
  }
  const flags = new Map<number, Set<string>>();
  const observed = new Set<number>();
  for (const [seq, group] of bySeq) {
    const ids = new Set(group.flatMap(row => row.uid === undefined ? [] : [row.uid]));
    for (const uid of ids) {
      if (!uids.includes(uid)) continue;
      const repeated = observed.has(uid);
      observed.add(uid);
      if (ids.size !== 1 || repeated) {
        flags.delete(uid);
        continue;
      }
      const sets = group.filter(row => row.uid === uid || (!renumbered && Number.isSafeInteger(seq) && seq > 0))
        .flatMap(row => row.flags ? [new Set([...row.flags].map(flag => flag.toLowerCase()))] : []);
      const first = sets[0];
      if (first && sets.every(set => set.size === first.size && [...set].every(flag => first.has(flag)))) {
        flags.set(uid, first);
      }
    }
  }
  return { rows, flags };
}

export async function readUidFlags(imap: ImapFlow, uids: number[]): Promise<Map<number, boolean>> {
  const { flags } = await fetchUidRows(imap, uids);
  return new Map([...flags].map(([uid, values]) => [uid, values.has("\\seen")]));
}
