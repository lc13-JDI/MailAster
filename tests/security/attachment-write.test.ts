import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { saveAttachment } from "../../src/security/save-path.js";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeSync: vi.fn(fs.writeSync) };
});

const exec = promisify(execFile);
describe("attachment publication", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync("/tmp/mailaster-publication-"); });
  afterEach(() => {
    vi.mocked(writeSync).mockClear();
    rmSync(dir, { recursive: true, force: true });
  });

  it("finishes a short write and removes uncommitted output after a write interruption", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const bytes = Buffer.from("0123456789");
    const short = (fd: number, data: Buffer) => fs.writeSync(fd, data, 0, 2);
    vi.mocked(writeSync).mockImplementationOnce(short);
    const saved = saveAttachment(dir, "完整.txt", bytes, ["m1", "1"]);
    expect(readFileSync(saved.path)).toEqual(bytes);
    const before = readdirSync(dir);
    vi.mocked(writeSync).mockImplementationOnce(short).mockImplementationOnce(() => { throw new Error("interrupted"); });
    expect(() => saveAttachment(dir, "中断.txt", bytes, ["m1", "2"])).toThrow("interrupted");
    expect(readdirSync(dir)).toEqual(before);
  });

  it("publishes a complete file once across two independent processes", async () => {
    const program = `
      const { saveAttachment } = await import(process.argv[1]);
      const result = saveAttachment(process.argv[2], "发票.pdf", Buffer.alloc(1024 * 1024, 42), ["account","message","1"]);
      process.stdout.write(JSON.stringify(result));
    `;
    const module = pathToFileURL(resolve("dist/security/save-path.js")).href;
    const calls = await Promise.all([1, 2].map(() => exec(process.execPath, ["--input-type=module", "-e", program, module, dir])));
    const results = calls.map(r => JSON.parse(r.stdout));
    expect(results.map(r => r.status).sort()).toEqual(["downloaded", "exists"]);
    expect(results[0].path).toBe(results[1].path);
    expect(readFileSync(results[0].path).equals(Buffer.alloc(1024 * 1024, 42))).toBe(true);
  });
});
