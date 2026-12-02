import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, readdirSync, symlinkSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { handleToolCall, type ToolContext } from "../../src/tools/registry.js";
import type { MailProvider } from "../../src/providers/interface.js";
import "../../src/tools/attachments.js";

describe("attachment tools", () => {
  let mockProvider: MailProvider;
  let ctx: ToolContext;
  let downloadDir: string;
  afterEach(() => rmSync(downloadDir, { recursive: true, force: true }));

  beforeEach(() => {
    downloadDir = mkdtempSync("/tmp/mailaster-download-");
    mockProvider = {
      type: "gmail",
      capabilities: { threads: true, filters: true, templates: true, signatures: true, vacation: true, unsubscribe: true, attachments: true, inboxSummary: true },
      downloadAttachment: vi.fn().mockResolvedValue({ filename: "invoice.pdf", data: Buffer.from("fake-pdf"), mimeType: "application/pdf" }),
    } as unknown as MailProvider;
    ctx = { accountManager: { listAccounts: vi.fn(), getAccount: vi.fn() } as any, getProvider: vi.fn().mockReturnValue(mockProvider) };
  });

  it("download_attachment saves to safe directory", async () => {
    const result = await handleToolCall("download_attachment", { account: "personal", message_id: "msg-1", attachment_id: "att-1", save_to: downloadDir }, ctx);
    expect(result.content[0].text).toContain("invoice.pdf");
  });

  it("preserves separate same-name MIME parts and recognizes a repeated download", async () => {
    const args = { account: "work", message_id: "message-1", attachment_id: "1", save_to: downloadDir };
    const first = JSON.parse((await handleToolCall("download_attachment", args, ctx)).content[0].text);
    const again = JSON.parse((await handleToolCall("download_attachment", args, ctx)).content[0].text);
    const other = JSON.parse((await handleToolCall("download_attachment", { ...args, attachment_id: "2" }, ctx)).content[0].text);
    expect(first).toMatchObject({ status: "downloaded", filename: "invoice.pdf", size: 8 });
    expect(again).toMatchObject({ status: "exists", path: first.path });
    expect(other.path).not.toBe(first.path);
    expect(readFileSync(first.path, "utf8")).toBe("fake-pdf");
    expect(existsSync(other.path)).toBe(true);
  });

  it("preserves occupied files and cleans its staging file after a conflict", async () => {
    const args = { account: "work", message_id: "m", attachment_id: "2", save_to: downloadDir };
    const saved = JSON.parse((await handleToolCall("download_attachment", args, ctx)).content[0].text);
    writeFileSync(saved.path, "original");
    const conflict = await handleToolCall("download_attachment", args, ctx);
    expect(conflict.isError).toBe(true);
    expect(readFileSync(saved.path, "utf8")).toBe("original");
    expect(readdirSync(dirname(saved.path))).toEqual(["invoice.pdf"]);
  });

  it("enforces the selected root before fetching and preserves a Chinese filename on concurrent calls", async () => {
    const chosen = join(downloadDir, "selected");
    mkdirSync(chosen);
    symlinkSync(downloadDir, join(chosen, "outside"));
    vi.stubEnv("MAILASTER_DOWNLOAD_DIR", chosen);
    try {
      const args = { account: "work", message_id: "m", attachment_id: "1" };
      const denied = await handleToolCall("download_attachment", { ...args, save_to: join(chosen, "outside") }, ctx);
      expect(denied.isError).toBe(true);
      expect(mockProvider.downloadAttachment).not.toHaveBeenCalled();
      vi.mocked(mockProvider.downloadAttachment).mockResolvedValue({ filename: "纸质..票据.pdf", data: Buffer.from("abc"), mimeType: "application/pdf" });
      const results = await Promise.all([1, 2].map(() => handleToolCall("download_attachment", args, ctx)));
      const saved = results.map(r => JSON.parse(r.content[0].text));
      expect(saved.map(r => r.status).sort()).toEqual(["downloaded", "exists"]);
      expect(saved[0].path).toBe(saved[1].path);
      expect(saved[0].filename).toBe("纸质..票据.pdf");
      expect(readFileSync(saved[0].path, "utf8")).toBe("abc");
    } finally { vi.unstubAllEnvs(); }
  });

  it("blocks path traversal in filename", async () => {
    (mockProvider.downloadAttachment as any).mockResolvedValue({ filename: "../../etc/passwd", data: Buffer.from("evil"), mimeType: "text/plain" });
    const result = await handleToolCall("download_attachment", { account: "personal", message_id: "msg-1", attachment_id: "att-1" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("traversal");
  });

  it("blocks saving to disallowed directories", async () => {
    const result = await handleToolCall("download_attachment", { account: "personal", message_id: "msg-1", attachment_id: "att-1", save_to: "/etc/cron.d" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not allowed");
  });

  it("blocks saving to home directory root via traversal", async () => {
    const result = await handleToolCall("download_attachment", { account: "personal", message_id: "msg-1", attachment_id: "att-1", save_to: "/tmp/../etc" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not allowed");
  });
});
