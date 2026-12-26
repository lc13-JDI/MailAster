import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { clientFixture, startMailboxFixture } from "./fixture-environment.mjs";

it("checks IMAP, reads and downloads without changing flags, then marks just the chosen UID as read", async () => {
  const fixture = await startMailboxFixture();
  const { env } = fixture;
  let client: Client | undefined;
  try {
    const path = join(env.MAILASTER_CONFIG_DIR, "accounts.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    for (const alias of ["sender", "receiver"]) {
      const binding = data.accounts[alias];
      binding.preset = "fudan-mail";
      delete binding.smtpHost;
      delete binding.smtpPort;
    }
    writeFileSync(path, JSON.stringify(data));
    await fixture.control({ seed: "invoices", faults: ["unmarked-folders", "unselectable-sent"] });
    const { stdout } = await promisify(execFile)(process.execPath, [clientFixture, "probe"], { env, timeout: 15_000 });
    expect(JSON.parse(stdout)).toMatchObject({ imap: "ok", smtp: "disabled", folderStatus: "ok" });

    client = await fixture.client();
    async function call(name: string, args: Record<string, unknown> = {}, refused = false) {
      const result = await client!.callTool({ name, arguments: { account: "receiver", ...args } });
      const text = (result.content as { text: string }[])[0].text;
      expect(!!result.isError, text).toBe(refused);
      return text;
    }
    expect(await call("list_labels")).toContain("INBOX");
    const page = await call("search_emails", {
      folder: "INBOX", subject: "隔离发票 2", sender: "billing@example.com",
      since: "2026-11-01T00:00:00+08:00", before: "2026-12-01T00:00:00+08:00",
    });
    expect(page).toContain("**Read status:** unread");
    const message_id = /\*\*(imap-[\w-]+)\*\*/.exec(page)?.[1];
    expect(message_id).toBeTruthy();
    const mail = await call("read_email", { message_id });
    expect(mail).toContain("合成单据");
    expect(mail).toContain("发票.txt");
    const attachment = { message_id, attachment_id: "2", save_to: env.MAILASTER_DOWNLOAD_DIR };
    const saved = JSON.parse(await call("download_attachment", attachment));
    expect(readFileSync(saved.path, "utf8")).toBe("synthetic document 1");
    expect(JSON.parse(await call("download_attachment", attachment))).toMatchObject({ status: "exists", path: saved.path });
    const unread = async () => (await fixture.control({})).received.map((item: { unread: boolean }) => item.unread);
    expect(await unread()).toEqual([true, true, true, true, true]);

    await call("mark_read", { message_id });
    await client.close();
    client = await fixture.client();
    expect(await call("read_email", { message_id })).toContain("**Read status:** read");
    expect(await call("mark_read", { message_id, read: false }, true)).toContain("only supports");
    expect(await call("list_drafts", {}, true)).toContain("only supports");
    expect(await unread()).toEqual([true, false, true, true, true]);
  } finally {
    try { await client?.close(); }
    finally { await fixture.close(); }
  }
}, 30_000);
