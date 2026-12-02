import type { ImapFlow, MessageStructureObject, SearchObject } from "imapflow";
import { observeDraftDecorations } from "./draft-append.js";

const generatedMessageId = /^<[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}@mailaster\.local>$/i;
const composedHeaders = new Set(["message-id", "x-mailaster-draft-root", "date", "from", "to", "cc", "bcc", "reply-to", "subject", "in-reply-to", "references", "mime-version", "content-type", "content-transfer-encoding"]);

export function revisionQuery(root: number): SearchObject {
  return { deleted: false, or: [{ uid: String(root) }, { header: { "X-MailAster-Draft-Root": `<uid.${root}>` } }] };
}

function inspectSource(source: Buffer, uid: number) {
  const text = source.toString("latin1");
  const separator = /\r\n\r\n|\n\n|\r\r/.exec(text);
  const headers = (separator ? text.slice(0, separator.index) : "").replace(/(?:\r\n|\r|\n)[ \t]+/g, " ")
    .split(/\r\n|\r|\n/).map(line => /^([^:\s]+):[ \t]*(.*)$/.exec(line))
    .filter(match => !!match).map(match => ({ name: match[1].toLowerCase(), value: match[2].trim() }));
  const ids = headers.filter(h => h.name === "message-id");
  const generatedIndex = headers.findIndex(h => h.name === "message-id" && generatedMessageId.test(h.value));
  const markers = headers.filter(h => h.name === "x-mailaster-draft-root");
  const rootMatch = markers.length === 1 && /^<uid\.([1-9]\d{0,9})>$/.exec(markers[0].value);
  const marker = rootMatch && Number(rootMatch[1]) <= 0xffffffff ? Number(rootMatch[1]) : null;
  const root = !separator ? null : markers.length ? marker : uid;
  const hasCrlf = text.includes("\r\n"), hasLf = /(?<!\r)\n/.test(text), hasCr = /\r(?!\n)/.test(text);
  const lineEndings = Number(hasCrlf) + Number(hasLf) + Number(hasCr) > 1 ? "mixed" : hasCrlf ? "crlf" : hasLf ? "lf" : hasCr ? "cr" : "none";
  let trailingLineBreaks = 0;
  const bodyStart = separator ? separator.index + separator[0].length : text.length;
  for (let i = text.length - 1; i >= bodyStart && (text[i] === "\n" || text[i] === "\r"); i--) {
    if (text[i] === "\n" && i > bodyStart && text[i - 1] === "\r") i--;
    trailingLineBreaks++;
  }
  return { root, summary: {
    rootMarker: !separator ? "unavailable" : !markers.length ? "absent" : marker === null ? "invalid" : "valid",
    messageIdCount: ids.length, mailasterMessageId: generatedIndex >= 0,
    leadingHeaders: generatedIndex < 0 ? null : generatedIndex > 0,
    additionalHeaders: headers.some(h => !composedHeaders.has(h.name)),
    traceHeaders: headers.some(h => ["received", "return-path", "delivered-to", "authentication-results"].includes(h.name)),
    lineEndings, trailingLineBreaks: separator ? trailingLineBreaks : null,
    appendDecoration: observeDraftDecorations(text),
  } };
}

async function peek(imap: ImapFlow, uid: number, withVersionFields: boolean) {
  try {
    // ImapFlow emits BODY.PEEK[] and BODY.PEEK[HEADER.FIELDS ...] for these queries.
    const fields = withVersionFields ? { headers: ["x-mailaster-draft-root", "in-reply-to", "references"], envelope: true, flags: true } : {};
    const msg = await imap.fetchOne(uid, { uid: true, source: true, ...fields }, { uid: true });
    if (!msg || msg.uid !== uid || !msg.source) return { status: "missing", msg: null };
    return { status: "ok", msg };
  } catch { return { status: "error", msg: null }; }
}

type AttachmentNodes = (node: MessageStructureObject | undefined) => MessageStructureObject[];

// Compare the small second MIME part used by the acceptance fixture, including
// the partial fetch shape used by downloadAttachment. Return only byte counts.
async function checkPartTwo(imap: ImapFlow, uid: number, attachments: AttachmentNodes) {
  try {
    const meta = await imap.fetchOne(uid, { uid: true, bodyStructure: true }, { uid: true });
    if (!meta || meta.uid !== uid || !meta.bodyStructure) return { status: "unavailable" };
    const node = attachments(meta.bodyStructure).find(part => part.part === "2");
    if (!node) return { status: "absent" };
    const declared = node.size;
    if (declared === undefined || !Number.isSafeInteger(declared) || declared < 0 || declared >= 256 * 1024) return { status: "outside-sample" };
    async function byteCount(part: string | { key: string; start: number; maxLength: number }) {
      try {
        const msg = await imap.fetchOne(uid, { uid: true, bodyParts: [part] }, { uid: true });
        return msg && msg.uid === uid ? msg.bodyParts?.get("2")?.length ?? null : null;
      } catch { return null; }
    }
    const partial = await byteCount({ key: "2", start: 0, maxLength: declared + 1 });
    const whole = await byteCount("2");
    return { status: "sampled", declared, partial, whole };
  } catch { return { status: "unavailable" }; }
}

async function checkOne(imap: ImapFlow, uid: number, own: string[], attachments: AttachmentNodes) {
  const first = await peek(imap, uid, false);
  const repeat = await peek(imap, uid, true);
  const version = repeat.msg;
  const firstRaw = first.msg?.source, secondRaw = version?.source;
  const raw = firstRaw ?? secondRaw;
  const observed = raw ? inspectSource(raw, uid) : null;
  const from = version?.envelope?.from;
  return { root: observed?.root ?? null, summary: {
    sourceFetch: first.status, versionFetch: repeat.status,
    stable: firstRaw && secondRaw ? firstRaw.equals(secondRaw) : null,
    deleted: version?.flags ? version.flags.has("\\Deleted") : null,
    fromMatchesAccount: from ? from.length === 1 && own.includes((from[0].address ?? "").toLowerCase()) : null,
    attachmentPartTwo: await checkPartTwo(imap, uid, attachments),
    ...observed?.summary,
  } };
}

async function checkSearch(imap: ImapFlow, query: SearchObject | null, older: number, newer: number) {
  const unknown = { older: null, newer: null, others: null };
  if (!query) return { status: "unavailable", ...unknown };
  try {
    const matches = await imap.search(query, { uid: true });
    if (!matches) return { status: "unavailable", ...unknown };
    return { status: matches.length ? "ok" : "empty", older: matches.includes(older), newer: matches.includes(newer), others: matches.some(uid => uid !== older && uid !== newer) };
  } catch { return { status: "error", ...unknown }; }
}

/** Called under one validated EXAMINE lock. No message text, opaque IDs or server errors leave this module. */
export async function checkDraftSources(imap: ImapFlow, older: number, newer: number, own: string[], attachments: AttachmentNodes) {
  const first = await checkOne(imap, older, own, attachments);
  const second = await checkOne(imap, newer, own, attachments);
  const root = first.root;
  const versionSearch = await checkSearch(imap, root ? revisionQuery(root) : null, older, newer);
  const headerSearch = await checkSearch(imap, root ? { deleted: false, header: { "X-MailAster-Draft-Root": `<uid.${root}>` } } : null, older, newer);
  return {
    older: first.summary, newer: second.summary, sameRoot: root && second.root ? root === second.root : null,
    versionSearch, headerSearch, uidPlus: imap.capabilities.has("UIDPLUS"), move: imap.capabilities.has("MOVE"),
    originalAppendBytes: "unavailable",
  };
}

export type DraftPairReport = Awaited<ReturnType<typeof checkDraftSources>>;
