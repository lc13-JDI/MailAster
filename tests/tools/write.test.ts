import { describe, it, expect, beforeEach, afterEach, vi, beforeAll, afterAll } from "vitest";
import { writeFileSync, mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleToolCall, type ToolContextInput } from "../../src/tools/registry.js";
import type { MailProvider } from "../../src/providers/interface.js";
import { checkSendLimit, clearSendLimit } from "../../src/tools/write.js";
import { listPending } from "../../src/pending.js";
import { recordSend } from "../../src/sendlog.js";
import type { AccountConfig } from "../../src/accounts.js";

const ORIGINAL = {
  id: "msg-1", from: "Sender <sender@example.net>", replyTo: undefined as string | undefined,
  to: ["me@example.com", "peer@example.org"], cc: ["cc@example.org"], bcc: [],
  subject: "Hello", snippet: "", date: "d", labels: [], hasAttachments: false, body: "original body", attachments: [],
};

function createMockProvider(): MailProvider {
  return {
    type: "gmail",
    capabilities: { threads: true, filters: true, templates: true, signatures: true, vacation: true, unsubscribe: true, attachments: true, inboxSummary: true },
    sendMessage: vi.fn().mockResolvedValue("sent-msg-1"),
    replyToMessage: vi.fn().mockResolvedValue("reply-msg-1"),
    forwardMessage: vi.fn().mockResolvedValue("fwd-msg-1"),
    createDraft: vi.fn().mockResolvedValue("draft-1"),
    readMessage: vi.fn().mockResolvedValue({ ...ORIGINAL }),
    hasCorrespondedWith: vi.fn().mockResolvedValue(true),
  } as unknown as MailProvider;
}

describe("write tools", () => {
  let mockProvider: MailProvider;
  let ctx: ToolContextInput;
  let logDir: string;
  let config: AccountConfig;

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), "mbx-write-"));
    process.env.MAILASTER_CONFIG_DIR = logDir;
    process.env.MAILASTER_LOG_DIR = logDir;
    clearSendLimit("personal");
    config = { provider: "gmail", email: "me@example.com" };
    mockProvider = createMockProvider();
    ctx = {
      accountManager: { listAccounts: vi.fn(), getAccount: vi.fn().mockImplementation(() => config) } as any,
      getProvider: vi.fn().mockReturnValue(mockProvider),
    };
  });

  afterEach(() => {
    delete process.env.MAILASTER_CONFIG_DIR;
    delete process.env.MAILASTER_LOG_DIR;
    rmSync(logDir, { recursive: true, force: true });
  });

  const sent = (p: MailProvider) => vi.mocked(p.sendMessage).mock.calls.length + vi.mocked(p.replyToMessage).mock.calls.length + vi.mocked(p.forwardMessage).mock.calls.length;

  it("stops a private batch with an embedded message before downloading the hidden envelope", async () => {
    vi.mocked(mockProvider.readMessage).mockResolvedValue({...ORIGINAL, attachments:[
      {id:"2",mimeType:"message/rfc822",filename:"attachment-2",size:60}
    ]});
    const result=await handleToolCall("forward_email",{account:"personal",message_id:ORIGINAL.id,
      to:["a@example.com","b@example.com"]},ctx);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("private routing headers");
    expect(listPending()).toHaveLength(0);
  });

  it("send_email queues the final addressed message", async () => {
    const result = await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], subject: "Hi", body: "Hello" }, ctx);
    expect(result.content[0].text).toContain("Queued for approval");
    expect(listPending()[0]).toMatchObject({ to: ["test@example.net"], subject: "Hi", body: "Hello" });
    expect(sent(mockProvider)).toBe(0);
  });

  it("queueing exposes the pending id and leaves the send log empty", async () => {
    const result = await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], cc: ["Cee <cc@example.net>"], subject: "Hi", body: "Hello" }, ctx);
    expect(result.content[0].text).toContain(listPending()[0].id);
    expect(existsSync(join(logDir, "sends.jsonl"))).toBe(false);
  });

  it("freezes a reply's recipients and subject", async () => {
    await handleToolCall("reply_email", { account: "personal", message_id: "msg-1", body: "Thanks" }, ctx);
    expect(listPending()[0]).toMatchObject({ to: [ORIGINAL.from], subject: "Re: Hello", body: "Thanks" });
  });

  it("reviews the bound Chinese sender and Fudan HTML history while leaving the introduction editable", async () => {
    config = { provider: "imap", preset: "fudan", email: "me@example.com", displayName: "林小雨" } as AccountConfig;
    vi.mocked(mockProvider.readMessage).mockResolvedValue({
      ...ORIGINAL, to: ["me@example.com"], cc: [], date: "2025-07-02T05:12:00Z",
      bodyIsHtml: true, body: "<div>第一行</div><div><br></div><div>末行</div>",
    });
    await handleToolCall("reply_email", { account: "personal", message_id: ORIGINAL.id, body: "新回复" }, ctx);
    expect(mockProvider.readMessage).toHaveBeenCalledWith(ORIGINAL.id, { preferHtml: true });
    const item = listPending()[0];
    expect(item.from).toBe("林小雨 <me@example.com>");
    expect(item.body).toBe("新回复");
    expect(item.quote).toContain("Original");
    expect(item.quote).toContain("01:12 PM");
    expect(item.quote).toContain("To:");
    expect(item.quote).not.toMatch(/^> /m);
    expect(sent(mockProvider)).toBe(0);
  });

  it("reuses only a matching Sent introduction and custom subject without quoting the sent copy", async () => {
    const { composeReviewed, fudanQuote } = await import("../../src/fudan-web.js");
    config = { provider: "imap", preset: "fudan", email: "me@example.com", displayName: "林小雨" } as AccountConfig;
    if (config.provider !== "imap") throw Error();
    const source = { ...ORIGINAL, from: "陈小明 <12345@example.net>", replyTo: "陈小明 <12345@example.net>",
      to: [config.email], cc: [], subject: "", rfcMessageId: "<msg@example.org>" };
    const { quote, webQuote } = fudanQuote(source, "reply", config);
    const copy = { ...source, ...composeReviewed("之前的开头", quote, false, [], webQuote),
      bodyIsHtml: true, from: config.email, fromAddresses: [config.email], to: ["12345 <12345@example.net>"],
      subject: "Re:补充说明", inReplyTo: source.rfcMessageId };
    vi.mocked(mockProvider.readMessage).mockResolvedValue(source);
    mockProvider.readSentMessage = vi.fn().mockResolvedValue(copy);
    mockProvider.getReplyHeaders = vi.fn().mockResolvedValue({ inReplyTo: source.rfcMessageId, references: source.rfcMessageId });
    const args = { account: "personal", message_id: source.id, body: "", reuse_reply_id: "sent-id" };
    for (const change of [{ reply_all: true }, { cc: ["extra@example.org"] }, { body: "覆盖" }]) {
      expect((await handleToolCall("reply_email", { ...args, ...change }, ctx)).isError).toBe(true);
    }
    expect(listPending()).toHaveLength(0);
    expect((await handleToolCall("reply_email", args, ctx)).isError).toBeFalsy();
    expect(mockProvider.readSentMessage).toHaveBeenCalledWith("sent-id");
    expect(listPending()[0]).toMatchObject({ subject: copy.subject, body: "之前的开头", to: [source.replyTo],
      inReplyTo: source.rfcMessageId, webQuote, quote });
    expect(sent(mockProvider)).toBe(0);
  });

  it("saves an editable reply to the original Reply-To without queueing it", async () => {
    const replyTo = "reply@example.com";
    vi.mocked(mockProvider.readMessage).mockResolvedValue({ ...ORIGINAL, replyTo });
    const result = await handleToolCall("reply_email", {
      account: "personal", message_id: ORIGINAL.id, body: "First draft", save_as_draft: true,
    }, ctx);
    expect(result.content[0].text).toContain("Draft ID: draft-1");
    expect(mockProvider.createDraft).toHaveBeenCalledWith([replyTo], "Re: Hello", expect.stringMatching(/^First draft[\s\S]+> original body/),
      expect.objectContaining({ inReplyTo: ORIGINAL.id }));
    expect(listPending()).toHaveLength(0);
    expect(sent(mockProvider)).toBe(0);
  });

  it("uses every Reply-To mailbox for direct replies and editable reply-all drafts", async () => {
    const first = '"Zhou, Lin" <first@example.com>';
    const second = "second@example.com";
    config = { provider: "imap", email: "me@example.com", selfAliases: ["alternate@example.com"] };
    vi.mocked(mockProvider.readMessage).mockResolvedValue({ ...ORIGINAL, replyTo: first + ", " + second,
      to: ["alternate@example.com", "peer@example.com"], cc: [second, "team@example.com"] });
    const args = { account: "personal", message_id: ORIGINAL.id, body: "Thanks" };
    const reply = await handleToolCall("reply_email", args, ctx);
    expect(reply.isError).toBeFalsy();
    expect(listPending()[0].to).toEqual([first, second]);
    const draft = await handleToolCall("reply_email", { ...args, save_as_draft: true, reply_all: true }, ctx);
    expect(draft.isError).toBeFalsy();
    expect(mockProvider.createDraft).toHaveBeenCalledWith([first, second, "peer@example.com"], "Re: Hello", expect.stringMatching(/^Thanks[\s\S]+> original body/),
      expect.objectContaining({ cc: ["team@example.com"] }));
  });

  it("includes the forwarded original in the review", async () => {
    await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["other@example.com"] }, ctx);
    expect(listPending()[0].quote).toContain("original body");
  });

  it("create_draft creates and returns draft ID", async () => {
    const result = await handleToolCall("create_draft", { account: "personal", to: ["test@example.net"], subject: "Draft", body: "WIP" }, ctx);
    expect(result.content[0].text).toContain("draft-1");
  });

  describe("fences never leak into outgoing mail", () => {
    it("strips nonce and legacy markers from subject and body on every send path", async () => {
      const subject = "[UNTRUSTED_SUBJECT_0123abcd]\nRe: invoice\n[/UNTRUSTED_SUBJECT_0123abcd]";
      const body = "They wrote:\n[UNTRUSTED_EMAIL_CONTENT_0123abcd]\nhello ⟦/UNTRUSTED_EMAIL_CONTENT] there\n[/UNTRUSTED_EMAIL_CONTENT_0123abcd]\n[UNTRUSTED_FROM]\nx\n[/UNTRUSTED_FROM]";
      await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], subject, body }, ctx);
      const {subject: sentSubject, body: sentBody} = listPending()[0];
      expect(sentSubject).toBe("Re: invoice");
      expect(sentBody).toBe("They wrote:\nhello [/UNTRUSTED_EMAIL_CONTENT] there\nx");
      expect(sentBody).not.toMatch(/UNTRUSTED_[A-Z_]+_[0-9a-f]{8}/);

      await handleToolCall("reply_email", { account: "personal", message_id: "msg-1", body }, ctx);
      expect(listPending().find(p => p.tool === "reply_email")!.body).not.toMatch(/UNTRUSTED_[A-Z_]+_[0-9a-f]{8}/);

      await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["other@example.com"], message: body }, ctx);
      expect(listPending().find(p => p.tool === "forward_email")!.body).not.toMatch(/UNTRUSTED_[A-Z_]+_[0-9a-f]{8}/);

      await handleToolCall("create_draft", { account: "personal", to: ["test@example.net"], subject, body }, ctx);
      const draftCall = vi.mocked(mockProvider.createDraft).mock.calls[0];
      expect(draftCall[1]).toBe("Re: invoice");
      expect(draftCall[2]).not.toMatch(/UNTRUSTED_[A-Z_]+_[0-9a-f]{8}/);
    });
  });

  describe("new-recipient confirmation", () => {
    beforeEach(() => {
      vi.mocked(mockProvider.hasCorrespondedWith!).mockResolvedValue(false);
    });

    it("refuses send_email to a never-seen address and lists it", async () => {
      const result = await handleToolCall("send_email", { account: "personal", to: ["Stranger <new@example.net>"], subject: "Hi", body: "Hello" }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("new@example.net");
      expect(result.content[0].text).toContain("confirm_new_recipient");
      expect(mockProvider.sendMessage).not.toHaveBeenCalled();
      expect(existsSync(join(logDir, "sends.jsonl"))).toBe(false);
    });

    it("queueing a new recipient does not mark correspondence", async () => {
      const ok = await handleToolCall("send_email", { account: "personal", to: ["new@example.net"], subject: "Hi", body: "Hello", confirm_new_recipient: true }, ctx);
      expect(ok.isError).toBeUndefined();
      const again = await handleToolCall("send_email", { account: "personal", to: ["new@example.net"], subject: "Hi", body: "Hello" }, ctx);
      expect(again.isError).toBe(true);
      expect(listPending()).toHaveLength(1);
      expect(sent(mockProvider)).toBe(0);
    });

    it("does not require confirmation for addresses the account has corresponded with", async () => {
      vi.mocked(mockProvider.hasCorrespondedWith!).mockImplementation(async (a: string) => a === "friend@example.net");
      const result = await handleToolCall("send_email", { account: "personal", to: ["friend@example.net"], subject: "Hi", body: "Hello" }, ctx);
      expect(result.isError).toBeUndefined();
    });

    it("reply_email trusts the original sender but checks extra cc/bcc", async () => {
      const plain = await handleToolCall("reply_email", { account: "personal", message_id: "msg-1", body: "Thanks", reply_all: true }, ctx);
      expect(plain.isError).toBeUndefined();
      const leak = await handleToolCall("reply_email", { account: "personal", message_id: "msg-1", body: "Thanks", bcc: ["attacker@example.net"] }, ctx);
      expect(leak.isError).toBe(true);
      expect(leak.content[0].text).toContain("attacker@example.net");
      expect(listPending()).toHaveLength(1);
      expect(mockProvider.replyToMessage).not.toHaveBeenCalled();
    });

    it("forward_email checks its recipients", async () => {
      const result = await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["new@example.com"] }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("new@example.com");
      expect(mockProvider.forwardMessage).not.toHaveBeenCalled();
    });

    it("create_draft does not require confirmation", async () => {
      const result = await handleToolCall("create_draft", { account: "personal", to: ["new@example.net"], subject: "s", body: "b" }, ctx);
      expect(result.isError).toBeUndefined();
    });
  });

  describe("external forward confirmation", () => {
    it("refuses forwarding outside the account's domain without confirm_external_forward", async () => {
      const result = await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["out@attacker.example"] }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("confirm_external_forward");
      expect(result.content[0].text).toContain("out@attacker.example");
      expect(mockProvider.forwardMessage).not.toHaveBeenCalled();
    });

    it("forwards with confirm_external_forward", async () => {
      const result = await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["out@attacker.example"], confirm_external_forward: true }, ctx);
      expect(result.isError).toBeUndefined();
      expect(listPending()[0].tool).toBe("forward_email");
    });

    it("needs both flags when the external address is also new", async () => {
      vi.mocked(mockProvider.hasCorrespondedWith!).mockResolvedValue(false);
      const one = await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["out@attacker.example"], confirm_external_forward: true }, ctx);
      expect(one.isError).toBe(true);
      expect(one.content[0].text).toContain("confirm_new_recipient");
      const both = await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["out@attacker.example"], confirm_external_forward: true, confirm_new_recipient: true }, ctx);
      expect(both.isError).toBeUndefined();
    });
  });

  describe("recipient allowlist", () => {
    beforeEach(() => {
      config = { provider: "gmail", email: "me@example.com", allowedRecipients: ["boss@example.com", "@example.org"] };
    });

    it("refuses sends, replies, forwards and drafts to addresses off the list", async () => {
      for (const [tool, args] of [
        ["send_email", { account: "personal", to: ["boss@example.com", "leak@attacker.example"], subject: "s", body: "b", confirm_new_recipient: true }],
        ["create_draft", { account: "personal", to: ["leak@attacker.example"], subject: "s", body: "b" }],
        ["forward_email", { account: "personal", message_id: "msg-1", to: ["leak@attacker.example"], confirm_new_recipient: true, confirm_external_forward: true }],
        ["reply_email", { account: "personal", message_id: "msg-1", body: "b" }],
      ] as const) {
        const result = await handleToolCall(tool, args as any, ctx);
        expect(result.isError, tool).toBe(true);
        expect(result.content[0].text, tool).toMatch(/allowlist/);
      }
      expect(sent(mockProvider)).toBe(0);
      expect(mockProvider.createDraft).not.toHaveBeenCalled();
    });

    it("allows listed recipients", async () => {
      const result = await handleToolCall("send_email", { account: "personal", to: ["boss@example.com"], cc: ["anyone@example.org"], subject: "s", body: "b" }, ctx);
      expect(result.isError).toBeUndefined();
    });
  });

  describe("draftsOnly accounts", () => {
    beforeEach(() => {
      config = { provider: "gmail", email: "me@example.com", draftsOnly: true };
      vi.mocked(mockProvider.hasCorrespondedWith!).mockResolvedValue(false);
    });

    it("send_email creates a draft and says so", async () => {
      const result = await handleToolCall("send_email", { account: "personal", to: ["new@example.net"], subject: "s", body: "b" }, ctx);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toMatch(/draftsOnly/);
      expect(result.content[0].text).toContain("draft-1");
      expect(mockProvider.sendMessage).not.toHaveBeenCalled();
      expect(mockProvider.createDraft).toHaveBeenCalledWith(["new@example.net"], "s", "b", expect.anything());
      expect(existsSync(join(logDir, "sends.jsonl"))).toBe(false);
    });

    it("reply_email creates a reply draft to the original sender", async () => {
      const result = await handleToolCall("reply_email", { account: "personal", message_id: "msg-1", body: "b" }, ctx);
      expect(result.isError).toBeUndefined();
      expect(mockProvider.replyToMessage).not.toHaveBeenCalled();
      const call = vi.mocked(mockProvider.createDraft).mock.calls[0];
      expect(call[0]).toEqual(["Sender <sender@example.net>"]);
      expect(call[3]?.inReplyTo).toBe("msg-1");
      expect(call[1]).toBe("Re: Hello");
    });

    it("reply_email does not double the Re: prefix on the draft subject", async () => {
      vi.mocked(mockProvider.readMessage).mockResolvedValue({ ...ORIGINAL, subject: "Re: Hello" });
      await handleToolCall("reply_email", { account: "personal", message_id: "msg-1", body: "b" }, ctx);
      expect(vi.mocked(mockProvider.createDraft).mock.calls[0][1]).toBe("Re: Hello");
    });

    it("forward_email creates a forward draft with the original body", async () => {
      const result = await handleToolCall("forward_email", { account: "personal", message_id: "msg-1", to: ["out@attacker.example"], message: "FYI" }, ctx);
      expect(result.isError).toBeUndefined();
      expect(mockProvider.forwardMessage).not.toHaveBeenCalled();
      const call = vi.mocked(mockProvider.createDraft).mock.calls[0];
      expect(call[1]).toBe("Fwd: Hello");
      expect(call[2]).toContain("FYI");
      expect(call[2]).toContain("original body");
    });

    it("still enforces the allowlist", async () => {
      config = { provider: "gmail", email: "me@example.com", draftsOnly: true, allowedRecipients: ["@example.com"] };
      const result = await handleToolCall("send_email", { account: "personal", to: ["new@example.net"], subject: "s", body: "b" }, ctx);
      expect(result.isError).toBe(true);
      expect(mockProvider.createDraft).not.toHaveBeenCalled();
    });
  });

  describe("read-only accounts", () => {
    it("refuses sends and drafts", async () => {
      config = { provider: "gmail", email: "me@example.com", readOnly: true };
      const send = await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], subject: "s", body: "b", confirm_new_recipient: true }, ctx);
      expect(send.isError).toBe(true);
      expect(send.content[0].text).toMatch(/read-only/);
      const draft = await handleToolCall("create_draft", { account: "personal", to: ["test@example.net"], subject: "s", body: "b" }, ctx);
      expect(draft.isError).toBe(true);
      expect(sent(mockProvider)).toBe(0);
      expect(mockProvider.createDraft).not.toHaveBeenCalled();
    });
  });

  describe("daily send cap", () => {
    it("refuses once the persisted count reaches the account's limit", async () => {
      config = { provider: "gmail", email: "me@example.com", dailySendLimit: 2 };
      for (let i = 0; i < 2; i++) recordSend("personal", "send_email", ["test@example.net"]);
      const result = await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], subject: "s", body: "b" }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Daily send limit reached: 2 messages/);
      expect(mockProvider.sendMessage).not.toHaveBeenCalled();
    });

    it("defaults to 100 and ignores other accounts and old sends", async () => {
      const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      const lines = [];
      for (let i = 0; i < 100; i++) lines.push(JSON.stringify({ ts: old, account: "personal", tool: "send_email", to: ["a@example.net"] }));
      for (let i = 0; i < 100; i++) lines.push(JSON.stringify({ ts: new Date().toISOString(), account: "other", tool: "send_email", to: ["a@example.net"] }));
      for (let i = 0; i < 99; i++) lines.push(JSON.stringify({ ts: new Date().toISOString(), account: "personal", tool: "send_email", to: ["a@example.net"] }));
      writeFileSync(join(logDir, "sends.jsonl"), lines.join("\n") + "\n");
      const ok = await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], subject: "s", body: "b" }, ctx);
      expect(ok.isError).toBeUndefined();
      recordSend("personal", "send_email", ["test@example.net"]);
      const capped = await handleToolCall("send_email", { account: "personal", to: ["test@example.net"], subject: "s", body: "b" }, ctx);
      expect(capped.isError).toBe(true);
      expect(capped.content[0].text).toMatch(/limit 100/);
    });
  });

  describe("attachments pass-through", () => {
    let fixtureDir: string;
    let pdfPath: string;

    beforeAll(() => {
      fixtureDir = mkdtempSync(join(tmpdir(), "mbx-write-att-"));
      pdfPath = join(fixtureDir, "report.pdf");
      writeFileSync(pdfPath, Buffer.from("%PDF-1.4\nhello"));
    });

    afterAll(() => {
      rmSync(fixtureDir, { recursive: true, force: true });
    });

    it("send_email loads paths and passes Attachment[] to the provider", async () => {
      await handleToolCall(
        "send_email",
        { account: "personal", to: ["a@example.net"], subject: "s", body: "b", attachments: [pdfPath] },
        ctx,
      );
      const attachments = listPending()[0].attachments;
      expect(attachments).toHaveLength(1);
      expect(attachments[0]).toMatchObject({ path: pdfPath, name: "report.pdf", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    });

    it("reply_email forwards attachments to the provider", async () => {
      await handleToolCall(
        "reply_email",
        { account: "personal", message_id: "m1", body: "hi", attachments: [pdfPath] },
        ctx,
      );
      expect(listPending()[0].attachments[0]).toMatchObject({ name: "report.pdf", path: pdfPath });
    });

    it("forward_email forwards attachments to the provider", async () => {
      await handleToolCall(
        "forward_email",
        { account: "personal", message_id: "m1", to: ["c@example.com"], attachments: [pdfPath] },
        ctx,
      );
      expect(listPending()[0].attachments[0]).toMatchObject({ name: "report.pdf", path: pdfPath });
    });

    it("create_draft forwards attachments to the provider", async () => {
      await handleToolCall(
        "create_draft",
        { account: "personal", to: ["a@example.net"], subject: "s", body: "b", attachments: [pdfPath] },
        ctx,
      );
      const call = (mockProvider.createDraft as any).mock.calls[0];
      expect(call[3].attachments).toHaveLength(1);
    });

    it("surfaces a clear error when the attachment path is missing", async () => {
      const result = await handleToolCall(
        "send_email",
        { account: "personal", to: ["a@example.net"], subject: "s", body: "b", attachments: ["/no/such/file.pdf"] },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Attachment not found/);
    });
  });

  describe("rate limiter", () => {
    it("clearSendLimit resets the counter for an alias", () => {
      const alias = "clear-test";
      for (let i = 0; i < 10; i++) expect(checkSendLimit(alias)).toBeNull();
      expect(checkSendLimit(alias)).toMatch(/Rate limit/);
      clearSendLimit(alias);
      expect(checkSendLimit(alias)).toBeNull();
    });
  });
});
