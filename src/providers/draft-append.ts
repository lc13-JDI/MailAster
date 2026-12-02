// This vocabulary is for read-only diagnostics. Recognition does not permit
// a field to be added to a replacement draft.
const diagnosticNames = new Set([
  "received", "return-path", "delivered-to", "authentication-results", "x-originating-ip",
  "x-qq-imap", "x-qq-mid", "x-qq-mailinfo", "x-qq-replyhash", "x-qq-ssf", "x-qq-feat", "x-qq-xmrinfo",
  "x-qq-orgsender", "x-qq-business-origin", "x-qq-business-info", "x-qq-mime", "x-qq-send-size",
  "x-qq-style", "x-qq-mailer", "x-qq-message-id", "x-qq-goodbg", "x-qq-bg", "x-qq-ssfinfo",
  "x-qq-ssfn", "x-qq-sender", "x-qq-attach", "x-qq-uuid", "x-qq-replyheader",
  "x-uid", "x-uidl", "x-status", "x-keywords", "status", "x-mailer", "mime-version",
  "from", "sender", "to", "cc", "bcc", "reply-to", "subject", "message-id", "content-type",
]);
const generatedId = /^Message-ID: <[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}@mailaster\.local>$/i;
const mixedBoundary = /(?:^|\r\n)Content-Type: multipart\/mixed; boundary="(----=_Part_[a-f0-9]{24})"(?:\r\n|$)/;

const qqStorageFields = ["x-qq-imap", "x-qq-mid", "x-qq-ssf"];

function qqPrefixLength(saved: Buffer): number {
  // Three single-line ASCII fields, each within RFC 5322's 998-octet limit.
  const lines = saved.toString("latin1", 0, 3000).split("\r\n", 4);
  if (lines.length !== 4) return 0;
  let length = 0;
  for (const [index, name] of qqStorageFields.entries()) {
    const line = lines[index];
    if (line.length > 998 || !line.toLowerCase().startsWith(name + ":")) return 0;
    const value = line.slice(name.length + 1);
    if (!/^[\t\x20-\x7e]+$/.test(value) || !value.trim()) return 0;
    length += line.length + 2;
  }
  return length;
}

function isFoldedReceived(prefix: string): boolean {
  const lines = prefix.split("\r\n");
  if (lines.pop() !== "" || lines.length < 2 || lines.some(line => line.length > 998)) return false;
  const [first, ...continuations] = lines;
  if (!/^Received:[ \t]*[\x21-\x7e][\x20-\x7e]*$/i.test(first)) return false;
  return continuations.every(line =>
    /^[ \t]+[\x21-\x7e][\x20-\x7e]*$/.test(line) && !/^[ \t]+[!-9;-~]+:/.test(line));
}

function matchesStorageField(expected: Buffer, saved: Buffer, domain: "qq.com" | "163.com"): boolean {
  // These servers prepend a single field and preserve every byte after its CRLF.
  const extra = saved.length - expected.length;
  if (extra <= 0 || extra > (domain === "qq.com" ? 1000 : 8192)) return false;
  const prefix = saved.toString("latin1", 0, extra);
  const valid = domain === "qq.com" ? /^X-QQ-MID: *[\x21-\x7e][\x20-\x7e]*\r\n$/i.test(prefix) : isFoldedReceived(prefix);
  if (!valid) return false;
  const firstLineEnd = expected.indexOf("\r\n");
  return firstLineEnd >= 0 && generatedId.test(expected.toString("latin1", 0, firstLineEnd))
    && expected.equals(saved.subarray(extra));
}

export function matchesAppendedDraft(expected: Buffer, saved: Buffer, accountDomain?: string): boolean {
  if (expected.equals(saved)) return true;
  const domain = accountDomain?.toLowerCase();
  if ((domain === "qq.com" || domain === "163.com") && matchesStorageField(expected, saved, domain)) return true;
  const received = domain === "qq.com" || domain === "m.fudan.edu.cn" ? saved.subarray(qqPrefixLength(saved)) : saved;
  if (received.length === expected.length) return expected.equals(received);
  // Only a multipart epilogue lies beyond all the user-visible MIME parts.
  // A trailing CRLF added to a single-part 8bit message changes its body.
  if (received.length !== expected.length + 4 || !received.subarray(-4).equals(Buffer.from("\r\n\r\n"))) return false;
  const headerEnd = expected.indexOf("\r\n\r\n");
  if (headerEnd < 0) return false;
  const boundary = mixedBoundary.exec(expected.toString("latin1", 0, headerEnd))?.[1];
  if (!boundary) return false;
  const closing = Buffer.from("\r\n--" + boundary + "--\r\n");
  return expected.subarray(-closing.length).equals(closing) && expected.equals(received.subarray(0, expected.length));
}

export function observeDraftDecorations(source: string) {
  const headerEnd = source.indexOf("\r\n\r\n");
  const headers = headerEnd < 0 ? "" : source.slice(0, headerEnd);
  const fields = headers.split(/\r\n(?![ \t])/);
  const idIndex = fields.findIndex(field => generatedId.test(field));
  const prefix = idIndex < 0 ? null : fields.slice(0, Math.min(32, idIndex)).map(field => {
    const colon = field.indexOf(":");
    const name = colon > 0 ? field.slice(0, colon).toLowerCase() : "";
    const value = field.slice(colon + 1);
    return {
      name: diagnosticNames.has(name) ? name : name.startsWith("x-qq-") ? "other-qq" : "other",
      folded: value.includes("\r\n"), printable: /^[\t\x20-\x7e]*$/.test(value.replace(/\r\n[ \t]/g, " ")),
    };
  });
  const boundary = mixedBoundary.exec(headers)?.[1];
  let closingBoundaryCrlfs: number | null = null;
  if (boundary) {
    const delimiter = "\r\n--" + boundary + "--";
    const end = source.lastIndexOf(delimiter);
    if (end >= headerEnd + 4) {
      const tail = source.slice(end + delimiter.length);
      if (/^(?:\r\n)*$/.test(tail)) closingBoundaryCrlfs = tail.length / 2;
    }
  }
  return { prefix, prefixCount: idIndex < 0 ? null : idIndex, closingBoundaryCrlfs };
}
