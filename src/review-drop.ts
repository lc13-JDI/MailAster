import { createHash, randomUUID, type Hash } from "node:crypto";
import { closeSync, constants, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exactKeys, type PickedFile } from "./review-edits.js";
import { MAX_COMPOSE_BYTES, DEFAULT_SEND_BYTES } from "./security/attachment-limits.js";
import { guessMimeType } from "./security/attachment-loader.js";
import { stripInvisibleChars } from "./security/sanitize.js";

// Keep each private component call small enough for a stdio bridge.
export const dropBytes = 96 * 1024;
export const dropSchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 255 },
    ref: { type: "string", pattern: "^drop-[0-9a-f]{32}$" },
    size: { type: "integer", minimum: 1, maximum: MAX_COMPOSE_BYTES },
    offset: { type: "integer", minimum: 0, maximum: MAX_COMPOSE_BYTES },
    bytes: { type: "string", maxLength: (dropBytes / 3) * 4 },
  },
  required: ["name", "ref", "size", "offset", "bytes"],
  additionalProperties: false,
};

type PartialFile = { id: string; ref: string; name: string; size: number; received: number; digest: Hash };

// A single anonymous file per review, created lazily. No browser-supplied
// name becomes a path. Unlink before writing so even a crash leaves no file.
function anonymousFile() {
  const path = join(tmpdir(), "mailaster-drop-" + randomUUID());
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    unlinkSync(path);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export class ReviewDrop {
  private fd?: number;
  private end = 0;
  private partial?: PartialFile;
  private closed = false;
  constructor(
    private readonly pages: number,
    private readonly limit = DEFAULT_SEND_BYTES,
  ) {}
  interrupt() {
    this.partial = undefined;
  }
  close() {
    this.closed = true;
    this.interrupt();
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      closeSync(fd);
    }
  }
  private read(start: number, size: number) {
    if (this.fd === undefined || start + size > this.end) throw Error("Missing dropped file");
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(this.fd, data, offset, size - offset, start + offset);
      if (!n) throw Error("Truncated dropped file");
      offset += n;
    }
    return data;
  }
  accept(input: unknown, id: string, batch: boolean, picks: Map<string, PickedFile>) {
    if (this.closed || !input || typeof input !== "object" || Array.isArray(input) || picks.size >= 500)
      throw Error("Upload unavailable");
    const raw = input as Record<string, unknown>;
    const { name, ref, size, offset, bytes } = raw;
    if (
      !exactKeys(raw, dropSchema.required) ||
      typeof name !== "string" ||
      !name ||
      name.trim() !== name ||
      Buffer.byteLength(name) > 255 ||
      /[/\\\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(name) ||
      stripInvisibleChars(name).removed ||
      /^(?:\.{1,2}|accounts\.json|credentials\.json|recipient-index\.key|sends\.jsonl(?:\.old)?)$/i.test(name) ||
      (batch && /\.eml$/i.test(name)) ||
      typeof ref !== "string" ||
      !/^drop-[0-9a-f]{32}$/.test(ref) ||
      picks.has(ref) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > this.limit ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= size ||
      typeof bytes !== "string" ||
      bytes.length > dropSchema.properties.bytes.maxLength
    )
      throw Error("Invalid dropped file");
    const part = Buffer.from(bytes, "base64");
    if (part.length !== Math.min(dropBytes, size - offset) || part.toString("base64") !== bytes)
      throw Error("Incomplete chunk");
    if (offset === 0) {
      // Bound temporary storage even when files are removed and re-added.
      if (this.end + size > (this.pages + 1) * this.limit || this.partial?.ref === ref) throw Error("Upload limit");
      this.partial = { id, name, ref, size, received: 0, digest: createHash("sha256") };
    }
    const f = this.partial;
    if (!f || id !== f.id || ref !== f.ref || name !== f.name || size !== f.size || offset !== f.received)
      throw Error("Unexpected chunk");
    const fd = (this.fd ??= anonymousFile());
    if (writeSync(fd, part, 0, part.length, this.end + offset) !== part.length) throw Error("Short write");
    f.digest.update(part);
    f.received += part.length;
    if (f.received === size) {
      const start = this.end;
      this.end += size;
      this.partial = undefined;
      const mime = guessMimeType(name);
      picks.set(ref, {
        id,
        file: {
          path: "",
          name,
          size,
          sha256: f.digest.digest("hex"),
          mimeType: typeof mime === "string" ? mime : "application/octet-stream",
          readDrop: () => this.read(start, size),
        },
      });
    }
    return f.received;
  }
}
