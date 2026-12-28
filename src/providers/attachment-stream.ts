import { decode as decodeQuotedPrintable } from "libqp";

export class DownloadLimitError extends Error {}

// FETCH ranges can split an encoded quartet, a soft line break or an escape.
// Never expose a partial result as a completed download.
export async function* decodeAttachment(source: AsyncIterable<Buffer>, encoding: string, limit: number) {
  let carry = "",
    padded = false,
    total = 0;
  function count(chunk: Buffer) {
    total += chunk.length;
    if (total > limit) throw new DownloadLimitError("Attachment exceeds the " + limit / 1048576 + " MiB limit.");
    return chunk;
  }
  for await (const chunk of source) {
    if (encoding === "base64") {
      const ascii = carry + chunk.toString("latin1").replace(/[\r\n\t ]/g, "");
      if (!ascii.length) continue;
      if (padded || !/^[A-Za-z0-9+/]*={0,2}$/.test(ascii)) throw Error("Invalid base64 attachment.");
      const end = ascii.length - (ascii.length % 4);
      carry = ascii.slice(end);
      if (!end) continue;
      const block = ascii.slice(0, end);
      padded = block.endsWith("=");
      if (padded && (carry || !/^[A-Za-z0-9+/]{2,3}={1,2}$/.test(block.slice(-4))))
        throw Error("Invalid base64 attachment.");
      yield count(Buffer.from(block, "base64"));
    } else if (encoding === "quoted-printable") {
      const lines = carry + chunk.toString("latin1");
      const end = lines.lastIndexOf("\n") + 1;
      carry = lines.slice(end);
      // RFC 2045 lines are at most 76 characters. Tolerate long lines but
      // reject unbounded input, including runs of whitespace.
      if (lines.split("\n").some((line) => line.length > 4096)) throw Error("Invalid quoted-printable attachment.");
      if (end) yield count(decodeQuotedPrintable(lines.slice(0, end)));
    } else yield count(chunk);
  }
  if (carry && encoding === "base64") throw Error("Invalid base64 attachment.");
  if (carry) yield count(decodeQuotedPrintable(carry));
}
