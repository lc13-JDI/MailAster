import { it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ImapProvider } from "../src/providers/imap.js";
import { saveAttachmentStream } from "../src/security/save-path.js";
import { MAX_DOWNLOAD_BYTES } from "../src/security/attachment-limits.js";
const MiB = 1024 * 1024;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(resolve("临时文件_流式附件-"));
  vi.stubEnv("MAILASTER_DOWNLOAD_DIR", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function fixture(size: number, encoding: string, read: (start: number, len: number) => Buffer) {
  const release = vi.fn();
  const provider = Object.assign(Object.create(ImapProvider.prototype), {
    lockMessage: async () => ({ folder: "INBOX", uid: 1, lock: { release } }),
    messageId: () => "fixture",
    imap: {
      fetchOne: async (uid: number, q: any) => {
        if (q.bodyStructure)
          return {
            uid,
            bodyStructure: { part: "1", disposition: "attachment", type: "application/pdf", size, encoding },
          };
        const { start = 0, maxLength = size } = q.bodyParts[0];
        return { uid, bodyParts: new Map([["1", read(start, maxLength)]]) };
      },
    },
  }) as ImapProvider;
  return {
    release,
    download: () =>
      provider.streamAttachment("fixture", "1", async (meta, chunks) =>
        saveAttachmentStream(dir, meta.filename, chunks, ["test", meta.partId]),
      ),
  };
}

it("downloads a file above 50 MiB without collecting it, and checks duplicate bytes and conflicts", async () => {
  expect(MAX_DOWNLOAD_BYTES).toBe(500 * MiB);
  const block = Buffer.alloc(256 * 1024, 65);
  const size = process.env.MAILASTER_TEST_LARGE === "1" ? MAX_DOWNLOAD_BYTES : 51 * MiB + 19;
  const f = fixture(size, "binary", (start, len) => block.subarray(0, Math.min(len, size - start)));
  const saved = await f.download();
  expect(statSync(saved.path).size).toBe(size);
  expect((await f.download()).status).toBe("exists");
  const changed = fixture(size, "binary", (start, len) =>
    start === 0 ? Buffer.alloc(len, 7) : block.subarray(0, Math.min(len, size - start)),
  );
  await expect(changed.download()).rejects.toThrow(/occupies/);
  expect(statSync(saved.path).size).toBe(size);
  expect(f.release).toHaveBeenCalledTimes(2);
});
it("rejects larger than 500 MiB before fetching binary data", async () => {
  const read = vi.fn(() => Buffer.alloc(0));
  const f = fixture(500 * MiB + 1, "binary", read);
  await expect(f.download()).rejects.toThrow(/500 MiB/);
  expect(read).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
});
it.each(["base64", "quoted-printable"])("decodes %s across arbitrary FETCH boundaries", async (encoding) => {
  const encoded = encoding === "base64" ? "Y\r\nWJj\nZ A==\r\n" : "a=62=\r\nc=64";
  const bytes = Buffer.from(encoded);
  const { decodeAttachment } = await import("../src/providers/attachment-stream.js");
  async function* chunks() {
    for (const b of bytes) yield Buffer.from([b]);
  }
  const result: Buffer[] = [];
  for await (const b of decodeAttachment(chunks(), encoding, 4)) result.push(b);
  expect(Buffer.concat(result).toString()).toBe("abcd");
  await expect(
    (async () => {
      for await (const b of decodeAttachment(chunks(), encoding, 3)) void b;
    })(),
  ).rejects.toThrow(/limit|exceed/i);
});
it("never publishes a truncated file or a cancelled transfer", async () => {
  const f = fixture(2 * MiB, "binary", (start, len) => Buffer.alloc(start ? 0 : len, 7));
  await expect(f.download()).rejects.toThrow(/Incomplete/);
  expect(f.release).toHaveBeenCalledOnce();
  const signal = new AbortController();
  async function* chunks() {
    yield Buffer.from("valid");
    signal.abort();
  }
  await expect(saveAttachmentStream(dir, "a", chunks(), ["a"], signal.signal)).rejects.toThrow();
  expect(readdirSync(dir)).toEqual([]);
});
it("does not replace a file placed in the destination while a transfer was running", async () => {
  async function* chunks() {
    yield Buffer.from("aaa");
    writeFileSync(resolve(dir, readdirSync(dir)[0], "a"), "bbb");
    yield Buffer.alloc(0);
  }
  await expect(saveAttachmentStream(dir, "a", chunks(), ["a"])).rejects.toThrow(/occupies/);
  const parent = resolve(dir, readdirSync(dir)[0]);
  expect(readdirSync(parent)).toEqual(["a"]);
  expect(readFileSync(resolve(parent, "a"), "utf8")).toBe("bbb");
});

it.each(["Zg==YQ==", "Zm9", "AA=1", "Zg== \r\nQQ=="])("rejects a malformed Base64 stream %j", async (text) => {
  const { decodeAttachment } = await import("../src/providers/attachment-stream.js");
  async function* chunks() {
    for (const c of text) yield Buffer.from(c);
  }
  await expect(
    (async () => {
      for await (const b of decodeAttachment(chunks(), "base64", 16)) void b;
    })(),
  ).rejects.toThrow(/base64/);
});
