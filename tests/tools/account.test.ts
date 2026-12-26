import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountManager } from "../../src/accounts.js";
import * as accountCli from "../../src/account-cli.js";
import { presetConfig } from "../../src/auth/presets.js";
import { handleToolCall, type ToolContext } from "../../src/tools/registry.js";
import "../../src/tools/account.js";

describe("account tools", () => {
  let tempDir: string;
  let ctx: ToolContext;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "mailaster-test-"));
    const accountManager = new AccountManager(tempDir);
    ctx = { accountManager, getProvider: vi.fn() };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("list_accounts returns empty when no accounts", async () => {
    const result = await handleToolCall("list_accounts", {}, ctx);
    expect(result.content[0].text).toContain("No accounts configured");
  });

  it("list_accounts shows configured accounts", async () => {
    ctx.accountManager.addAccount("personal", { provider: "gmail", email: "user@example.com" });
    const result = await handleToolCall("list_accounts", {}, ctx);
    expect(result.content[0].text).toContain("personal");
    expect(result.content[0].text).toContain("gmail");
    expect(result.content[0].text).not.toContain("user@example.com");
  });

  it("describes the IMAP-only preset and reports the actual IMAP check result", async () => {
    ctx.accountManager.addAccount("campus", presetConfig("fudan-mail", "mailaster-fixture@fudan.edu.cn"));
    const list = await handleToolCall("list_accounts", {}, ctx);
    expect(list.content[0].text).toContain("IMAP only");
    expect(list.content[0].text).not.toMatch(/chat review|@/);
    const status = { imap: "ok", smtp: "disabled", folderStatus: "ok", folders: [], capabilities: [] };
    vi.spyOn(accountCli, "checkBoundAccount").mockResolvedValueOnce(status)
      .mockResolvedValueOnce({ ...status, imap: "authentication rejected" });
    const check = () => handleToolCall("check_account", { account: "campus" }, ctx);
    expect((await check()).isError).toBe(false);
    expect((await check()).isError).toBe(true);
  });

  it("list_accounts shows approval and the untrusted-read lock like the other flags", async () => {
    ctx.accountManager.addAccount("gated", { provider: "gmail", email: "user@example.com", approval: "external", untrustedReadLock: "refuse", readOnly: false });
    const result = await handleToolCall("list_accounts", {}, ctx);
    expect(result.content[0].text).toContain("chat review required");
    expect(result.content[0].text).toContain("untrusted-read lock: refuse");
    expect(result.content[0].text).not.toContain("read-only");
  });

  it.each(["authenticate", "reauth", "remove_account"])("%s delegates changes to the local account UI", async (name) => {
    ctx.accountManager.addAccount("personal", { provider: "gmail", email: "user@example.com" });
    const result = await handleToolCall(name, { alias: "personal" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("mailaster account");
    expect(ctx.accountManager.getAccount("personal").email).toBe("user@example.com");
  });
});
