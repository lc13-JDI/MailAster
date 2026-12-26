import { openSync, constants, closeSync, fstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isInsideProtectedDir } from "./security/save-path.js";
import { sha256 } from "./providers/delivery.js";
import { decodeEntities, htmlToVisibleText } from "./security/html-text.js";
import { strictAddress } from "./providers/headers.js";

export function planRecipients(to: string[], cc: string[], bcc: string[], mode?: unknown) {
  const seen = new Set<string>();
  let duplicates = 0;
  function list(entries: string[]) {
    return entries.filter((value, index) => {
      const key = strictAddress(value);
      if (!key) throw Error(`Invalid recipient in position ${index + 1}. Use a single address per entry.`);
      if (seen.has(key)) {
        duplicates++;
        return false;
      }
      seen.add(key);
      return true;
    });
  }
  const result = { to: list(to), cc: list(cc), bcc: list(bcc) };
  if (!seen.size || seen.size > 100) throw Error("Choose between 1 and 100 distinct recipients.");
  const individual = mode === "individual" || (mode !== "shared" && result.to.length > 1 && !cc.length && !bcc.length);
  if (individual && (cc.length || bcc.length)) throw Error("Individual delivery cannot include Cc or Bcc.");
  if (!mode && result.to.length > 1 && (cc.length || bcc.length))
    throw Error("Specify shared to make multiple To addresses visible with Cc or Bcc.");
  return { ...result, duplicates, individual };
}

export function checkPrivateCopy(recipients: string[], parts: (string | Buffer)[]) {
  const addresses = recipients.map((r) => strictAddress(r)!.normalize("NFKC"));
  const inspect = (text: string) => {
    const source = text.replace(/\0/g, "");
    const raw = decodeEntities(source).normalize("NFKC").toLowerCase();
    // Check both the underlying links and the address a reader sees when
    // inline formatting separates the mailbox and domain.
    const values = [raw];
    if (raw.includes("%"))
      values.push(raw.replace(/%([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))).toLowerCase());
    if (raw.includes("@") && /<[a-z][a-z0-9:-]*[\s/>]/i.test(source))
      values.push(htmlToVisibleText(source).text.normalize("NFKC").toLowerCase());
    if (values.some((value) => addresses.some((a) => value.includes(a))))
      throw Error("A batch address occurs in shared content or an attachment. Remove the list and review again.");
  };
  for (const part of parts) {
    if (typeof part === "string") inspect(part);
    else {
      // Overlap the windows so a mailbox split across a read is still checked.
      const step = 64 * 1024;
      for (let offset = 0; offset < part.length; offset += step)
        inspect(part.toString("utf8", offset, offset + step + 4096));
    }
  }
}

export function readRecipients(path: string) {
  const resolved = resolve(path);
  if (!/\.txt$/i.test(path) || realpathSync(path) !== resolved || isInsideProtectedDir(resolved))
    throw Error("Choose a regular text list outside account storage.");
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) throw Error("Recipient list must be a small text file.");
    const lines = new TextDecoder("utf8", { fatal: true }).decode(readFileSync(fd)).split(/\r?\n/);
    const invalid: number[] = [];
    const recipients: string[] = [];
    lines.forEach((line, i) => {
      const address = line.trim();
      if (!address) return;
      if (!strictAddress(address)) invalid.push(i + 1);
      else recipients.push(address);
    });
    if (invalid.length) throw Error("Invalid address on line(s) " + invalid.slice(0, 20).join(", "));
    if (!recipients.length) throw Error("Recipient list is empty.");
    return recipients;
  } finally {
    closeSync(fd);
  }
}

export function listDigest(entries: string[]) {
  return sha256(Buffer.from(JSON.stringify(entries)));
}
