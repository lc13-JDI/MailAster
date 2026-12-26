import { describe, it, expect, vi, beforeEach } from "vitest";
import { ImapProvider } from "../../src/providers/imap.js";
import { encodeImapId } from "../../src/providers/imap-id.js";

function createMockImapClient() {
  const mailbox = { path: "Drafts", exists: 0, unseen: 0, uidValidity: 828n, uidNext: 400 };
  return {
    close: vi.fn(),
    connect: vi.fn(),
    logout: vi.fn(),
    search: vi.fn(),
    fetch: vi.fn(),
    fetchOne: vi.fn(),
    fetchAll: vi.fn(),
    download: vi.fn(),
    messageDelete: vi.fn(),
    messageFlagsAdd: vi.fn(),
    messageFlagsRemove: vi.fn(),
    messageMove: vi.fn(),
    mailboxCreate: vi.fn(),
    mailboxDelete: vi.fn(),
    list: vi.fn(),
    mailboxOpen: vi.fn().mockResolvedValue(mailbox),
    append: vi.fn().mockResolvedValue({ uid: 1, uidValidity: 828n }),
    capabilities: new Map([["UIDPLUS", true]]),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    on: vi.fn(),
    off: vi.fn(),
    mailbox,
  };
}

function revisionPages(imap: ReturnType<typeof createMockImapClient>, root: number, ...states: number[][]) {
  imap.mailbox.exists = 4;
  imap.fetchAll.mockImplementation(async () => {
    const active = states.length > 1 ? states.shift()! : states[0];
    return Array.from({ length: 4 }, (_, i) => {
      const uid = active[i] ?? 200 + i;
      const marker = active.includes(uid) && uid !== root ? `X-MailAster-Draft-Root: <uid.${root}>\r\n` : "";
      return { uid, seq: i + 1, flags: new Set(), headers: Buffer.from(marker + "Subject: fixture\r\n\r\n") };
    });
  });
}

function createMockTransport() {
  return {
    sendMail: vi.fn().mockResolvedValue({ messageId: "<test@example.com>" }),
  };
}

describe("ImapProvider", () => {
  let mockImap: ReturnType<typeof createMockImapClient>;
  let mockTransport: ReturnType<typeof createMockTransport>;
  let provider: ImapProvider;

  beforeEach(() => {
    mockImap = createMockImapClient();
    mockTransport = createMockTransport();
    provider = new ImapProvider(mockImap as any, mockTransport as any, "test@example.com");
  });

  it("refuses to clear Seen on the incoming-only Fudan provider before opening the mailbox", async () => {
    const campus = new ImapProvider(mockImap as any, undefined, "faculty@example.com", undefined, [], "fudan-mail");
    await expect(campus.markRead("INBOX:23", false)).rejects.toThrow(/mark.*read/i);
    expect(mockImap.getMailboxLock).not.toHaveBeenCalled();
    expect(mockImap.messageFlagsRemove).not.toHaveBeenCalled();
    campus.close();
    expect(mockImap.close).toHaveBeenCalledOnce();
  });

  it("has correct type and capabilities", () => {
    expect(provider.type).toBe("imap");
    expect(provider.capabilities.threads).toBe(false);
    expect(provider.capabilities.filters).toBe(false);
    expect(provider.capabilities.attachments).toBe(true);
    expect(provider.capabilities.inboxSummary).toBe(true);
  });

  it("separates an unnamed attached message from the primary body and reports only list and resend indicators",async()=>{
    mockImap.fetchAll.mockResolvedValue([{uid:23,seq:1,flags:new Set(),envelope:{},
      headers:Buffer.from("List-Id: <course.example.com>\r\nResent-From: relay@example.com\r\n"),
      bodyStructure:{type:"multipart/mixed",childNodes:[
        {part:"1",type:"message/rfc822",childNodes:[{part:"1.1",type:"text/plain"}]},
        {part:"2",type:"image/png",id:"<course@example.com>",size:4},
      ]}}]);
    const message=await provider.readMessage("INBOX:23");
    expect(message.body).toBe("");
    expect(message.attachments).toMatchObject([{id:"1",mimeType:"message/rfc822"},{id:"2",cid:"course@example.com"}]);
    expect(message.structure).toEqual({plain:false,html:false,embedded:1,inlineImages:1,listId:true,resent:true});
    expect(mockImap.download).not.toHaveBeenCalled();
  });

  it("keeps a material's original author addresses, Date, server receipt time and RFC thread identifiers separate", async () => {
    mockImap.fetchAll.mockResolvedValue([{ uid: 23, internalDate: new Date("2026-11-02T01:00:00Z"),
      envelope: { from: [{ name: "Lin", address: "lin+materials@example.com" }, { address: "coauthor@example.com" }],
        date: new Date("2026-11-01T14:00:00Z"), messageId: "<revision2@example.com>", inReplyTo: "<revision1@example.com>" },
      headers: Buffer.from("Date: Sun, 1 Nov 2026 22:00:00 +0800\r\nReferences: <brief@example.com>\r\n <revision1@example.com>\r\n\r\n"),
      bodyStructure: { type: "application/pdf" } }]);
    const read = await provider.readMessage("INBOX:23");
    expect(read).toMatchObject({ id: "INBOX:23", fromAddresses: ["lin+materials@example.com", "coauthor@example.com"],
      headerDate: "Sun, 1 Nov 2026 22:00:00 +0800", receivedAt: "2026-11-02T01:00:00.000Z", rfcMessageId: "<revision2@example.com>",
      inReplyTo: "<revision1@example.com>", references: "<brief@example.com> <revision1@example.com>" });
    expect(mockImap.fetchAll).toHaveBeenCalledOnce();
    expect(mockImap.fetchAll).toHaveBeenCalledWith([23], expect.objectContaining({ internalDate: true, headers: expect.arrayContaining(["date", "references"]) }), { uid: true });
  });

  it.each([undefined, "<server-placeholder@example.com>"])("reads the stored In-Reply-To when the IMAP envelope reports %s", async inReplyTo => {
    mockImap.fetchAll.mockResolvedValue([{ uid: 23, seq: 1, flags: new Set(),
      envelope: { messageId: "<revision@example.com>", inReplyTo },
      headers: Buffer.from("In-Reply-To:\r\n <initial@example.com>\r\nReferences: <initial@example.com>\r\n\r\n"),
      bodyStructure: { type: "application/pdf" } }]);
    const result = await provider.readMessage("INBOX:23");
    expect(result.inReplyTo).toBe("<initial@example.com>");
    expect(mockImap.fetchAll).toHaveBeenCalledWith([23], expect.objectContaining({
      headers: expect.arrayContaining(["in-reply-to"]),
    }), { uid: true });
  });

  it.each([
    ["=?UTF-8?B?PGluaXRpYWxAZXhhbXBsZS5jb20+?=", "<initial@example.com>"],
    ["=?us-ascii?Q?=3Cinitial=40?= =?us-ascii?Q?example.com=3E?=", "<initial@example.com>"],
    ["=?us-ascii?Q?=3Cx=40example.com=3E=0D=0AOther:_value?=", "=?us-ascii?Q?=3Cx=40example.com=3E=0D=0AOther:_value?="],
  ])("decodes a MIME-encoded parent identifier only when it contains one whole identifier", async (supplied, expected) => {
    mockImap.fetchAll.mockResolvedValue([{ uid: 23, seq: 1, flags: new Set(),
      envelope: { inReplyTo: supplied }, bodyStructure: { type: "application/pdf" } }]);
    expect((await provider.readMessage("INBOX:23")).inReplyTo).toBe(expected);
  });

  it("checks two scoped drafts in a single read-only lock, emitting only structural observations", async () => {
    const id = (uid: number) => encodeImapId("test@example.com", "Drafts", "828", uid, true);
    const generated = "Message-ID: <d19369fb-787f-4420-b3cd-253470ccbba4@mailaster.local>";
    const raw = (uid: number) => Buffer.from((uid === 1 ? [generated] : [
      "Received: local-private-trace", "Message-ID: <replacement@example.com>", generated, "X-MailAster-Draft-Root: <uid.1>",
    ]).concat(["Subject: private subject", "From: test@example.com", "", "sensitive body", "", ""]).join("\r\n"));
    Object.assign(mockImap.mailbox, { readOnly: true });
    mockImap.fetchOne.mockImplementation(async (uid, query) => {
      if (query.bodyStructure) return { uid, bodyStructure: { childNodes: uid === 1 ? [] : [{ part: "2", type: "application/octet-stream", disposition: "attachment", size: 4 }] } };
      if (query.bodyParts) return { uid, bodyParts: new Map([["2", Buffer.from(typeof query.bodyParts[0] === "string" ? "abcd\r\n" : "abcd\r")]]) };
      return { uid, source: raw(uid), flags: new Set(), envelope: { from: [{ address: "test@example.com" }] } };
    });
    mockImap.search.mockResolvedValueOnce([1]).mockResolvedValueOnce([]);
    const result = await provider.checkDraftPair(id(1), id(2));
    expect(result).toMatchObject({ sameRoot: true, older: { stable: true, rootMarker: "absent" },
      newer: { stable: true, rootMarker: "valid", lineEndings: "crlf", trailingLineBreaks: 2, messageIdCount: 2, mailasterMessageId: true, leadingHeaders: true, traceHeaders: true, fromMatchesAccount: true,
        attachmentPartTwo: { status: "sampled", declared: 4, whole: 6, partial: 5 } },
      versionSearch: { status: "ok", older: true, newer: false, others: false } });
    expect(JSON.stringify(result)).not.toMatch(/example\.com|mailaster\.local|private|sensitive|d19369fb/);
    expect(mockImap.getMailboxLock).toHaveBeenCalledExactlyOnceWith("Drafts", { readOnly: true });
    expect(mockImap.fetchOne.mock.calls.every(([uid, query, opts]) => [1, 2].includes(uid) && (query.source || query.bodyStructure || query.bodyParts) && opts.uid)).toBe(true);
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
    expect(mockImap.append).not.toHaveBeenCalled();
    expect(mockTransport.sendMail).not.toHaveBeenCalled();
  });

  it("refuses unscoped pairs, another folder or UIDVALIDITY and failed read-only selection before fetching", async () => {
    const id = (uid: number, folder = "Drafts", owner = "test@example.com", validity = "828") => encodeImapId(owner, folder, validity, uid, true);
    for (const other of ["Drafts:2", id(2, "Drafts", "other"), id(2, "INBOX"), id(2, "Drafts", "test@example.com", "42"), id(1)]) {
      await expect(provider.checkDraftPair(id(1), other)).rejects.toThrow();
    }
    await expect(provider.checkDraftPair(id(1, "INBOX"), id(2, "INBOX"))).rejects.toThrow();
    await expect(provider.checkDraftPair(id(1), id(2))).rejects.toThrow();
    expect(mockImap.fetchOne).not.toHaveBeenCalled();
  });

  it("reads a newly created draft directly by its returned id after reconnecting", async () => {
    mockImap.list.mockResolvedValue([{ path: "草稿箱", specialUse: "\\Drafts" }]);
    Object.assign(mockImap.mailbox, { uidValidity: 828n, path: "草稿箱" });
    mockImap.append.mockResolvedValue({ uid: 29, uidValidity: 828n });
    mockImap.fetchAll.mockResolvedValue([{
      uid: 29, envelope: { subject: "报销草稿" }, bodyStructure: { childNodes: [] },
    }]);
    mockImap.fetchOne.mockResolvedValue({ uid: 29, headers: Buffer.from("To: a@example.com\r\n\r\n") });
    const id = await provider.createDraft(["a@example.com"], "报销草稿", "正文");
    const fresh = new ImapProvider(mockImap as any, mockTransport as any, "test@example.com");
    expect((await fresh.readMessage(id)).subject).toBe("报销草稿");
    expect(mockImap.getMailboxLock).toHaveBeenLastCalledWith("草稿箱");
  });

  it("uses an exact unique Message-ID when ImapFlow inferred a UID without APPENDUID", async () => {
    mockImap.append.mockResolvedValue({ uid: 99 });
    mockImap.search.mockResolvedValue([37]);
    mockImap.fetchOne.mockImplementation(async () => ({
      uid: 37, headers: Buffer.from("To: \r\n\r\n"),
      envelope: { messageId: /^Message-ID: (.+)$/m.exec(mockImap.append.mock.calls[0][1].toString())![1].trim() },
      bodyStructure: { childNodes: [] },
    }));
    const id = await provider.createDraft([], "notes", "text");
    mockImap.fetchAll.mockResolvedValue([{ uid: 37, envelope: {}, bodyStructure: { childNodes: [] } }]);
    await provider.readMessage(id);
    expect(mockImap.fetchAll).toHaveBeenLastCalledWith([37], expect.anything(), { uid: true });
    mockImap.search.mockResolvedValue([37, 99]);
    await expect(provider.createDraft([], "", "")).rejects.toThrow(/uniquely/);
    mockImap.search.mockResolvedValue([37]);
    await expect(provider.createDraft([], "", "")).rejects.toThrow(/verify/);
  });

  it("checks the account and UIDVALIDITY before fetching, including attachment and legacy IDs", async () => {
    const a = new ImapProvider(mockImap as any, mockTransport as any, "a@example.com", "account-a");
    const b = new ImapProvider(mockImap as any, mockTransport as any, "a@example.com", "account-b");
    const id = await a.createDraft([], "", "first");
    await expect(b.readMessage(id)).rejects.toThrow(/another account/);
    await expect(a.readMessage("Drafts:1")).rejects.toThrow(/list drafts again/);
    mockImap.mailbox.uidValidity = 933n;
    await expect(a.downloadAttachment(id, "2")).rejects.toThrow(/UIDVALIDITY/);
    await expect(a.removeDraftVersion(id)).rejects.toThrow(/UIDVALIDITY/);
    expect(mockImap.fetchOne).not.toHaveBeenCalled();
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
  });

  it("rejects a draft whose folder lost its Drafts role after the id was issued", async () => {
    const id = await provider.createDraft([], "", "");
    mockImap.list.mockResolvedValue([{ path: "归档/草稿", specialUse: "\\Drafts" }]);
    await expect(provider.updateDraft(id, [], "", "")).rejects.toThrow(/not in the Drafts folder/);
    expect(mockImap.append).toHaveBeenCalledTimes(1);
  });

  it("verifies replacement bytes and siblings before deleting the old UID", async () => {
    const id = await provider.createDraft([], "", "first");
    mockImap.append.mockResolvedValue({ uid: 2, uidValidity: 828n });
    mockImap.fetchOne.mockImplementation(async (uid) => ({
      uid, source: uid === 1 ? Buffer.from("Subject: original\r\nIn-Reply-To: <p@example.com>\r\nReferences: <p@example.com>\r\n\r\nfirst") : mockImap.append.mock.calls[1][1],
      headers: Buffer.from("In-Reply-To: <p@example.com>\r\nReferences: <p@example.com>\r\n"),
    }));
    revisionPages(mockImap, 1, [1], [1, 2], [2]);
    mockImap.messageDelete.mockResolvedValue(true);
    const file = { filename: "报销.pdf", mimeType: "application/pdf", data: Buffer.from("A") };
    const next = await provider.updateDraft(id, [], "", "finished", { attachments: [file, { ...file, data: Buffer.from("B") }] });
    expect(next).not.toBe(id);
    expect(mockImap.messageDelete).toHaveBeenCalledWith(1, { uid: true });
    const raw = mockImap.append.mock.calls[1][1].toString();
    expect(raw).toContain("X-MailAster-Draft-Root: <uid.1>");
    expect(raw).toContain("In-Reply-To: <p@example.com>");
    expect(raw).toContain("QQ==");
    expect(raw).toContain("Qg==");
    mockImap.fetchOne.mockResolvedValue(false);
    await expect(provider.updateDraft(id, [], "", "stale")).rejects.toThrow(/no longer available/);
    expect(mockImap.append).toHaveBeenCalledTimes(2);
  });

  it("refuses a concurrent revision, a mismatched readback and a failed cleanup", async () => {
    const id = await provider.createDraft([], "", "first");
    mockImap.append.mockResolvedValue({ uid: 2, uidValidity: 828n });
    mockImap.fetchOne.mockImplementation(async (uid) => ({
      uid, source: uid === 1 ? Buffer.from("Subject: original\r\n\r\nfirst") : mockImap.append.mock.lastCall![1],
    }));
    revisionPages(mockImap, 1, [1], [1, 2, 3]);
    await expect(provider.updateDraft(id, [], "", "second")).rejects.toThrow(/conflicting/);
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
    revisionPages(mockImap, 1, [1]);
    mockImap.fetchOne.mockResolvedValueOnce({ uid: 1, source: Buffer.from("Subject: original\r\n\r\nfirst") }).mockResolvedValueOnce({ source: Buffer.from("bad") });
    await expect(provider.updateDraft(id, [], "", "second")).rejects.toThrow(/verified/);
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
    revisionPages(mockImap, 1, [1], [1, 2], [1, 2]);
    mockImap.messageDelete.mockResolvedValue(false);
    await expect(provider.updateDraft(id, [], "", "third")).rejects.toThrow(/cleanup failed/);
    await expect(provider.readDraftSource(id)).rejects.toThrow(/conflicting/);
    expect(mockTransport.sendMail).not.toHaveBeenCalled();
  });

  it("avoids mailbox-wide EXPUNGE when neither UIDPLUS nor MOVE is available", async () => {
    const id = await provider.createDraft([], "", "first");
    mockImap.capabilities.clear();
    await expect(provider.removeDraftVersion(id)).rejects.toThrow(/individually/);
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
  });

  it.each([[1, "\\deleted"], [2, "\\Draft"]] as const)("rejects the source FETCH for UID %s with flag %s before the version scan", async (uid, flag) => {
    const id = encodeImapId("test@example.com", "Drafts", "828", 1, true);
    revisionPages(mockImap, 1, [1]);
    mockImap.fetchOne.mockResolvedValue({ uid, flags: new Set([flag]), source: Buffer.from("Subject: fixture\r\n\r\nbody") });
    await expect(provider.readDraftSource(id)).rejects.toThrow(/no longer available/);
    expect(mockImap.fetchOne).toHaveBeenCalledWith(1, { uid: true, source: true, flags: true }, { uid: true });
    expect(mockImap.fetchAll).not.toHaveBeenCalled();
  });

  it("reads complete revision pages back to the root, excludes deleted copies, and catches a live sibling across pages", async () => {
    const id = encodeImapId("test@example.com", "草稿箱", "828", 6, true);
    mockImap.list.mockResolvedValue([{ path: "草稿箱", specialUse: "\\Drafts" }]);
    const marker = Buffer.from("X-MailAster-Draft-Root: <uid.5>\r\n\r\n");
    mockImap.fetchOne.mockImplementation(async (seq, query) => query.source
      ? { uid: 6, headers: marker, source: Buffer.concat([marker, Buffer.from("changed")]) } : { uid: seq, seq });
    mockImap.mailbox.exists = 260;
    let siblingDeleted = true;
    mockImap.fetchAll.mockImplementation(async (range, query) => {
      expect(query).toEqual({ uid: true, flags: true, headers: true });
      const [start, end] = range.split(":").map(Number);
      return Array.from({ length: end - start + 1 }, (_, index) => {
        const uid = start + index;
        return { seq: uid, uid, flags: new Set(uid === 5 ? ["\\Deleted"] : uid === 210 && siblingDeleted ? ["\\dElEtEd"] : []),
          headers: [6, 210].includes(uid) ? marker : Buffer.from("Subject: other\r\n\r\n") };
      });
    });
    await expect(provider.readDraftSource(id)).resolves.toBeInstanceOf(Buffer);
    expect(mockImap.fetchAll.mock.calls.map(call => call[0])).toEqual(["133:260", "5:132"]);
    siblingDeleted = false;
    await expect(provider.updateDraft(id, [], "", "stale")).rejects.toThrow(/extra active version/);
    expect(mockImap.append).not.toHaveBeenCalled();
    expect(mockImap.search).not.toHaveBeenCalled();
  });

  it("refuses incomplete pages, malformed or duplicated root fields, and mailbox changes during a scan", async () => {
    const id = encodeImapId("test@example.com", "Drafts", "828", 1, true);
    mockImap.fetchOne.mockResolvedValue({ uid: 1, headers: Buffer.from("\r\n"), source: Buffer.from("Subject: test\r\n\r\ninitial") });
    mockImap.mailbox.exists = 2;
    const row = (uid: number, header?: string) => ({ uid, seq: uid, flags: new Set(), headers: header === undefined ? undefined : Buffer.from(header === "\r\n" ? "Subject: fixture\r\n\r\n" : header) });
    const first = row(1, "\r\n");
    mockImap.fetchAll.mockResolvedValueOnce([{ ...row(2, "\r\n"), seq: 1 }, { ...row(3, "\r\n"), seq: 2 }]);
    await expect(provider.updateDraft(id, [], "", "new")).rejects.toThrow(/expected active version was missing/);
    mockImap.fetchAll.mockResolvedValueOnce([first]);
    await expect(provider.updateDraft(id, [], "", "new")).rejects.toThrow(/Incomplete or conflicting IMAP header page/);
    for (const rows of [[first, first], [first, row(2)], [first, { ...row(2), headers: Buffer.from("\r\n") }], [first, row(2, "X-MailAster-Draft-Root: <uid.1>")],
      [first, row(2, "X-MailAster-Draft-Root: nope\r\n")], [first, row(2, "X-MailAster-Draft-Root: <uid.1>\r\nX-MailAster-Draft-Root: <uid.1>\r\n")]]) {
      mockImap.fetchAll.mockResolvedValueOnce(rows);
      await expect(provider.updateDraft(id, [], "", "new")).rejects.toThrow();
    }
    for (const change of ["expunge", "exists", "flags"]) {
      mockImap.fetchAll.mockImplementationOnce(async () => {
        mockImap.on.mock.calls.findLast(([event]) => event === change)![1]();
        return [first, row(2, "\r\n")];
      });
      await expect(provider.updateDraft(id, [], "", "new")).rejects.toThrow(/mailbox view changed/);
    }
    mockImap.fetchAll.mockRejectedValueOnce(new Error("untrusted server text"));
    await expect(provider.updateDraft(id, [], "", "new")).rejects.toThrow("Draft header page read interrupted. List and read drafts again.");
    expect(mockImap.append).not.toHaveBeenCalled();
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
  });

  it.each(["UIDNEXT", "UIDVALIDITY", "last UID without UIDNEXT"])("stops before APPEND if the fresh selection changes %s silently", async change => {
    const id = encodeImapId("test@example.com", "Drafts", "828", 1, true);
    const headers = Buffer.from("Subject: fixture\r\n\r\n");
    const box = mockImap.mailbox;
    box.exists = 1;
    if (change.includes("without")) Object.assign(box, { uidNext: undefined });
    let tail = 1;
    mockImap.mailboxOpen.mockResolvedValueOnce(box).mockImplementationOnce(async () => {
      if (change === "UIDNEXT") box.uidNext++;
      else if (change === "UIDVALIDITY") box.uidValidity++;
      else tail++;
      return box;
    });
    mockImap.fetchOne.mockImplementation(async (_target, query) => query.source
      ? { uid: 1, source: headers } : { seq: 1, uid: tail });
    mockImap.fetchAll.mockResolvedValue([{ seq: 1, uid: 1, flags: new Set(), headers }]);
    await expect(provider.updateDraft(id, [], "", "new")).rejects.toThrow(/mailbox view changed/);
    expect(mockImap.append).not.toHaveBeenCalled();
    expect(mockImap.messageDelete).not.toHaveBeenCalled();
  });

  it("searchMessages queries IMAP and returns summaries", async () => {
    mockImap.search.mockResolvedValue([1, 2]);
    mockImap.fetchAll.mockResolvedValue([
      {
        uid: 1,
        envelope: {
          from: [{ address: "sender@example.com", name: "Sender" }],
          to: [{ address: "me@example.com", name: "Me" }],
          subject: "Test email",
          date: new Date("2026-03-27T10:00:00Z"),
          messageId: "<abc@example.com>",
        },
        flags: new Set(),
        bodyStructure: { childNodes: [] },
      },
    ]);

    const results = await provider.searchMessages("Test");
    expect(results).toHaveLength(1);
    expect(results[0].from).toContain("sender@example.com");
    expect(results[0].subject).toBe("Test email");
  });

  it("sendMessage uses SMTP transport", async () => {
    const id = await provider.sendMessage(["recipient@example.com"], "Hello", "Body text");
    expect(mockTransport.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "test@example.com",
        to: "recipient@example.com",
        subject: "Hello",
      })
    );
    expect(id).toContain("test@example.com");
  });

  it("listLabels returns IMAP folders as labels", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox", flags: new Set() },
      { path: "Sent", specialUse: "\\Sent", flags: new Set() },
      { path: "Work", specialUse: undefined, flags: new Set() },
    ]);

    const labels = await provider.listLabels();
    expect(labels).toHaveLength(3);
    expect(labels[0]).toEqual({ id: "INBOX", name: "INBOX", type: "system" });
    expect(labels[2]).toEqual({ id: "Work", name: "Work", type: "user" });
  });

  it("trashMessages uses discovered trash folder", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Trash", specialUse: "\\Trash" },
    ]);
    mockImap.messageMove.mockResolvedValue(true);

    await provider.trashMessages(["1", "2", "3"]);
    expect(mockImap.messageMove).toHaveBeenCalledWith(1, "Trash", { uid: true });
    expect(mockImap.messageMove).toHaveBeenCalledWith(2, "Trash", { uid: true });
    expect(mockImap.messageMove).toHaveBeenCalledWith(3, "Trash", { uid: true });
  });

  it("trashMessages falls back to standard Trash folder name when no specialUse match", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
    ]);
    mockImap.messageMove.mockResolvedValue(true);

    await provider.trashMessages(["5"]);
    expect(mockImap.messageMove).toHaveBeenCalledWith(5, "Trash", { uid: true });
  });

  it("trashMessages processes sequentially", async () => {
    mockImap.list.mockResolvedValue([{ path: "[Gmail]/Trash", specialUse: "\\Trash" }]);
    const order: number[] = [];
    mockImap.messageMove.mockImplementation(async (uid: any) => {
      order.push(typeof uid === "string" ? parseInt(uid) : uid);
      return true;
    });

    await provider.trashMessages(["1", "2", "3"]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("createDraft uses discovered drafts folder", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Drafts", specialUse: "\\Drafts" },
    ]);

    const id = await provider.createDraft(["a@b.com"], "Test subject", "Draft body");
    expect(id).toMatch(/^draft-/);
    expect(mockImap.getMailboxLock).toHaveBeenCalledWith("Drafts");
    expect(mockImap.append).toHaveBeenCalledWith("Drafts", expect.any(Buffer), ["\\Draft"]);
  });

  describe("reply threading", () => {
    const original = {
      uid: 7,
      envelope: { messageId: "<orig@example.net>", from: [{ address: "sender@example.net" }], to: [{ address: "test@example.com" }], subject: "Hello", date: new Date(0) },
      flags: new Set(),
      bodyStructure: undefined,
      headers: Buffer.from("References: <a@example.net>\r\n <b@example.net>\r\nSubject: Hello\r\n"),
    };

    function mockOriginal(message: unknown) {
      mockImap.fetchAll.mockResolvedValue([message]);
      mockImap.fetchOne.mockResolvedValue(message);
    }

    it("createDraft with inReplyTo writes In-Reply-To and References", async () => {
      mockImap.list.mockResolvedValue([{ path: "Drafts", specialUse: "\\Drafts" }]);
      mockOriginal(original);
      await provider.createDraft(["sender@example.net"], "Re: Hello", "body", { inReplyTo: "INBOX:7" });
      expect(mockImap.fetchOne).toHaveBeenCalledWith(7, expect.objectContaining({ envelope: true }), { uid: true });
      const raw = (mockImap.append.mock.calls[0][1] as Buffer).toString("utf-8");
      expect(raw).toContain("In-Reply-To: <orig@example.net>");
      expect(raw).toContain("References: <a@example.net> <b@example.net> <orig@example.net>");
    });

    it("createDraft without inReplyTo adds no threading headers", async () => {
      mockImap.list.mockResolvedValue([{ path: "Drafts", specialUse: "\\Drafts" }]);
      await provider.createDraft(["a@b.com"], "s", "body");
      const raw = (mockImap.append.mock.calls[0][1] as Buffer).toString("utf-8");
      expect(raw).not.toMatch(/In-Reply-To|References/);
    });

    it("References falls back to the original Message-ID when the original has none", async () => {
      mockImap.list.mockResolvedValue([{ path: "Drafts", specialUse: "\\Drafts" }]);
      mockOriginal({ ...original, headers: undefined });
      await provider.createDraft(["sender@example.net"], "Re: Hello", "body", { inReplyTo: "INBOX:7" });
      const raw = (mockImap.append.mock.calls[0][1] as Buffer).toString("utf-8");
      expect(raw).toContain("References: <orig@example.net>\r\n");
    });

    it("retains every Reply-To mailbox and keeps a comma inside its display name", async () => {
      const addresses = [{ name: "Zhou, Lin", address: "first@example.com" }, { address: "second@example.com" }];
      mockOriginal({ ...original, envelope: { ...original.envelope, replyTo: addresses } });
      const visible = '"Zhou, Lin" <first@example.com>, second@example.com';
      expect((await provider.readMessage("INBOX:7")).replyTo).toBe(visible);
      await provider.replyToMessage("INBOX:7", "thanks");
      expect(mockTransport.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: visible }));
    });

    it("refuses an ambiguous structured mailbox instead of reinterpreting it as two recipients", async () => {
      mockOriginal({ ...original, envelope: { ...original.envelope,
        replyTo: [{ address: "first@example.com, second@example.com" }] } });
      await expect(provider.replyToMessage("INBOX:7", "thanks")).rejects.toThrow(/Ambiguous/);
      expect(mockTransport.sendMail).not.toHaveBeenCalled();
    });

    it("does not reinsert a self alias when reply-all removes every recipient", async () => {
      const self = new ImapProvider(mockImap as any, mockTransport as any, "test@example.com", undefined, ["alternate@example.com"]);
      mockOriginal({ ...original, envelope: { ...original.envelope,
        replyTo: [{ address: "alternate@example.com" }, { address: "test@example.com" }] } });
      await expect(self.replyToMessage("INBOX:7", "thanks", { replyAll: true })).rejects.toThrow(/No reply recipients/);
      expect(mockTransport.sendMail).not.toHaveBeenCalled();
    });

    it("replyToMessage sends with In-Reply-To and References", async () => {
      mockOriginal(original);
      await provider.replyToMessage("INBOX:7", "thanks");
      expect(mockTransport.sendMail).toHaveBeenCalledWith(expect.objectContaining({
        subject: "Re: Hello",
        inReplyTo: "<orig@example.net>",
        references: "<a@example.net> <b@example.net> <orig@example.net>",
      }));
    });
  });

  it("createDraft falls back to standard Drafts folder name when no specialUse match", async () => {
    mockImap.list.mockResolvedValue([{ path: "INBOX", specialUse: "\\Inbox" }]);

    await provider.createDraft([], "subj", "body");
    expect(mockImap.append).toHaveBeenCalledWith("Drafts", expect.any(Buffer), ["\\Draft"]);
  });

  it("findSpecialFolder caches results to avoid repeated list calls", async () => {
    mockImap.list.mockResolvedValue([{ path: "[Gmail]/Trash", specialUse: "\\Trash" }]);
    mockImap.messageMove.mockResolvedValue(true);

    // Call trashMessages twice — list should only be called once due to cache
    await provider.trashMessages(["1"]);
    await provider.trashMessages(["2"]);
    expect(mockImap.list).toHaveBeenCalledTimes(1);
  });

  it("trashMessages locks the source folder encoded in compound message ids", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Trash", specialUse: "\\Trash" },
    ]);
    mockImap.messageMove.mockResolvedValue(true);

    await provider.trashMessages(["Sent:42", "Archive:99"]);
    // Each source folder should have been locked exactly once.
    const lockedFolders = mockImap.getMailboxLock.mock.calls.map(([folder]: any) => folder);
    expect(lockedFolders).toContain("Sent");
    expect(lockedFolders).toContain("Archive");
    expect(mockImap.messageMove).toHaveBeenCalledWith(42, "Trash", { uid: true });
    expect(mockImap.messageMove).toHaveBeenCalledWith(99, "Trash", { uid: true });
  });

  it("modifyLabels passes unknown labels through as IMAP keywords", async () => {
    // Per RFC 3501 §2.3.2, server- and user-defined keywords are valid
    // alongside the system flags. We pass them through rather than throwing
    // so workflows depending on custom keywords (e.g. "$Junk", project tags)
    // keep working. The previous behaviour threw on anything not in the
    // system-flag set.
    await provider.modifyLabels("INBOX:7", ["Work"], ["Personal"]);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(7, ["Work"], { uid: true });
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(7, ["Personal"], { uid: true });
  });

  it("modifyLabels normalises known flag names to canonical title case", async () => {
    await provider.modifyLabels("INBOX:5", ["Seen", "ANSWERED"], ["FLAGGED", "\\Draft"]);
    // Title case regardless of input casing; the leading backslash is added
    // when missing and preserved when present.
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(5, ["\\Seen", "\\Answered"], { uid: true });
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(5, ["\\Flagged", "\\Draft"], { uid: true });
  });

  it("modifyLabels translates UNREAD by inverting against \\Seen", async () => {
    // UNREAD is the logical inverse of \Seen (RFC 3501 §2.3.2): there is no
    // \Unseen flag. Adding UNREAD means removing \Seen, removing UNREAD
    // means adding \Seen. Crossing these so the abstraction matches Gmail's
    // UNREAD vocabulary.
    await provider.modifyLabels("INBOX:9", ["UNREAD"], []);
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(9, ["\\Seen"], { uid: true });
    expect(mockImap.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it("modifyLabels translates remove-UNREAD into add \\Seen", async () => {
    await provider.modifyLabels("INBOX:9", [], ["UNREAD"]);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(9, ["\\Seen"], { uid: true });
    expect(mockImap.messageFlagsRemove).not.toHaveBeenCalled();
  });

  it("modifyLabels maps STARRED to \\Flagged for Gmail parity", async () => {
    // Gmail's cross-provider star vocabulary is STARRED; on IMAP the
    // equivalent is the \Flagged system flag. Mapping here so callers using
    // the abstraction (markRead/starMessage on a generic MailProvider) work
    // the same against both providers.
    await provider.modifyLabels("INBOX:11", ["STARRED"], []);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(11, ["\\Flagged"], { uid: true });
  });

  it("modifyLabels handles a mix of standard, inverted, custom and Gmail-style names", async () => {
    await provider.modifyLabels("INBOX:13", ["UNREAD", "STARRED", "$Important"], ["Seen", "Project-X"]);
    // UNREAD adds → \Seen remove; STARRED adds → \Flagged add; $Important stays as-is.
    // remove Seen → \Seen remove (joins the UNREAD result); Project-X passes through.
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(13, ["\\Flagged", "$Important"], { uid: true });
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(13, ["\\Seen", "\\Seen", "Project-X"], { uid: true });
  });

  it("searchMessages with empty query uses recent-UID fallback instead of searching", async () => {
    mockImap.mailbox.exists = 3;
    mockImap.fetch.mockImplementation(async function* () {
      yield { uid: 1 };
      yield { uid: 2 };
      yield { uid: 3 };
    });
    mockImap.fetchAll.mockResolvedValue([
      { uid: 3, envelope: { from: [{ address: "a@x", name: "A" }], subject: "s", date: new Date(0), to: [] }, bodyStructure: { childNodes: [] } },
    ]);

    await provider.searchMessages("", 5);
    expect(mockImap.search).not.toHaveBeenCalled();
    expect(mockImap.fetch).toHaveBeenCalled();
    // The fetchAll downstream must also use { uid: true } so the UIDs from
    // listRecentUids aren't reinterpreted as sequence numbers.
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Object),
      { uid: true }
    );
  });

  it("searchMessages returns ids in folder:uid form", async () => {
    mockImap.search.mockResolvedValue([7]);
    mockImap.fetchAll.mockResolvedValue([
      { uid: 7, envelope: { from: [{ address: "a@x" }], to: [], subject: "x", date: new Date(0) }, bodyStructure: { childNodes: [] } },
    ]);
    const results = await provider.searchMessages("x");
    expect(results[0].id).toBe("INBOX:7");
  });

  it("searchMessages asks the server for UIDs, not sequence numbers", async () => {
    // imapflow's search() returns seq nums without { uid: true }. Without this,
    // the seq nums flow into fetchAll and either fetch the wrong rows or
    // return empty results on a mailbox with expunged messages.
    mockImap.search.mockResolvedValue([42]);
    mockImap.fetchAll.mockResolvedValue([
      { uid: 42, envelope: { from: [{ address: "a@x" }], to: [], subject: "x", date: new Date(0) }, bodyStructure: { childNodes: [] } },
    ]);
    await provider.searchMessages("hello", 10);
    expect(mockImap.search).toHaveBeenCalledWith(
      { or: [{ subject: "hello" }, { body: "hello" }] },
      { uid: true }
    );
    // And the fetchAll must also pass { uid: true } as its third options arg
    // so the returned UIDs aren't reinterpreted as sequence numbers.
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      [42],
      expect.objectContaining({ envelope: true, uid: true }),
      { uid: true }
    );
  });

  it("inboxSummary returns fresh unread count from server, not cached mailbox.unseen", async () => {
    // mailbox.unseen is populated by imapflow at SELECT time and never
    // refreshed. Marking messages read/unread, IDLE updates, and concurrent
    // changes from other clients don't touch it — the cached value can be
    // arbitrarily stale. We need to ask the server for a fresh count.
    mockImap.mailbox.exists = 100;
    mockImap.mailbox.unseen = 999; // stale — should be ignored
    mockImap.search.mockResolvedValue([10, 11, 12, 13]); // 4 unseen now
    mockImap.fetch.mockImplementation(async function* () {
      yield { uid: 98 };
      yield { uid: 99 };
      yield { uid: 100 };
    });
    mockImap.fetchAll.mockResolvedValue([]);

    const result = await provider.inboxSummary();
    expect(result.unread).toBe(4);
    expect(result.total).toBe(100);
    expect(mockImap.search).toHaveBeenCalledWith({ seen: false }, { uid: true });
  });

  it("inboxSummary reports zero unread when search returns empty array", async () => {
    mockImap.mailbox.exists = 50;
    mockImap.mailbox.unseen = 5;
    mockImap.search.mockResolvedValue([]);
    mockImap.fetch.mockImplementation(async function* () {});
    mockImap.fetchAll.mockResolvedValue([]);

    const result = await provider.inboxSummary();
    expect(result.unread).toBe(0);
  });

  it("inboxSummary tolerates search returning false (some imapflow paths)", async () => {
    mockImap.mailbox.exists = 50;
    mockImap.search.mockResolvedValue(false);
    mockImap.fetch.mockImplementation(async function* () {});
    mockImap.fetchAll.mockResolvedValue([]);

    const result = await provider.inboxSummary();
    expect(result.unread).toBe(0);
  });

  it("messagesSince asks the server for UIDs, not sequence numbers", async () => {
    // Same UID/seq mismatch as searchByText: search() without { uid: true }
    // returns seq nums, fetchAll then treats them as UIDs. Both call sites
    // need { uid: true } so the pipeline is UID-based end to end.
    const since = "2026-05-01T00:00:00Z";
    mockImap.search.mockResolvedValue([17, 23]);
    mockImap.fetchAll.mockResolvedValue([
      { uid: 23, envelope: { from: [{ address: "a@x" }], to: [], subject: "x", date: new Date(0) }, bodyStructure: { childNodes: [] } },
      { uid: 17, envelope: { from: [{ address: "b@x" }], to: [], subject: "y", date: new Date(0) }, bodyStructure: { childNodes: [] } },
    ]);

    const results = await provider.messagesSince(since);
    expect(mockImap.search).toHaveBeenCalledWith(
      { since: expect.any(Date) },
      { uid: true }
    );
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      [23, 17],
      expect.objectContaining({ envelope: true, uid: true }),
      { uid: true }
    );
    expect(results).toHaveLength(2);
    expect(results[0].id).toBe("INBOX:23");
  });

  it("messagesSince returns empty array and skips fetchAll when search has no hits", async () => {
    mockImap.search.mockResolvedValue([]);
    const results = await provider.messagesSince("2026-05-01T00:00:00Z");
    expect(results).toEqual([]);
    expect(mockImap.fetchAll).not.toHaveBeenCalled();
  });

  it("markRead passes uid:true so flag operations target the right message", async () => {
    mockImap.messageFlagsAdd.mockResolvedValue(true);
    mockImap.messageFlagsRemove.mockResolvedValue(true);
    mockImap.fetchAll.mockResolvedValueOnce([{ uid: 101, flags: new Set(["\\Seen"]) }])
      .mockResolvedValueOnce([{ uid: 101, flags: new Set() }]);
    await provider.markRead("INBOX:101", true);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(101, ["\\Seen"], { uid: true });
    await provider.markRead("INBOX:101", false);
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(101, ["\\Seen"], { uid: true });
  });

  it("refuses to confirm a rejected, missing or unverified read flag", async () => {
    mockImap.messageFlagsRemove.mockResolvedValueOnce(false).mockResolvedValue(true);
    await expect(provider.markRead("INBOX:101", false)).rejects.toThrow("did not confirm");
    for (const row of [false, { uid: 101 }, { uid: 101, flags: new Set(["\\Seen"]) }, { uid: 102, flags: new Set() }]) {
      mockImap.fetchAll.mockResolvedValueOnce(row ? [row] : []);
      await expect(provider.markRead("INBOX:101", false)).rejects.toThrow("Could not verify");
    }
  });

  it("starMessage passes uid:true so flag operations target the right message", async () => {
    await provider.starMessage("INBOX:202", true);
    expect(mockImap.messageFlagsAdd).toHaveBeenCalledWith(202, ["\\Flagged"], { uid: true });
    await provider.starMessage("INBOX:202", false);
    expect(mockImap.messageFlagsRemove).toHaveBeenCalledWith(202, ["\\Flagged"], { uid: true });
  });

  it("archiveMessage passes uid:true to messageMove", async () => {
    mockImap.list.mockResolvedValue([
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Archive", specialUse: "\\Archive" },
    ]);
    await provider.archiveMessage("INBOX:303");
    expect(mockImap.messageMove).toHaveBeenCalledWith(303, "Archive", { uid: true });
  });

  it("readMessage passes uid:true to fetchAll so the right message is returned", async () => {
    mockImap.fetchAll.mockResolvedValue([{
      uid: 42,
      envelope: { from: [{ address: "x@y" }], to: [], subject: "s", date: new Date(0) },
      flags: new Set(),
      bodyStructure: undefined,
    }]);
    await provider.readMessage("INBOX:42");
    // The third arg (FetchOptions) is what tells imapflow to treat 42 as a
    // UID rather than a sequence number. Without it, on a mailbox with
    // expunged messages the same number may identify a different row.
    expect(mockImap.fetchAll).toHaveBeenCalledWith(
      [42],
      expect.objectContaining({ envelope: true, uid: true }),
      { uid: true }
    );
  });

  it("downloadAttachment resolves filename and mime type from bodyStructure", async () => {
    mockImap.fetchOne.mockResolvedValueOnce({
      uid: 10,
      bodyStructure: {
        childNodes: [
          {
            part: "2", type: "application", subtype: "pdf",
            disposition: "attachment",
            parameters: { name: "invoice.pdf" },
            size: 8,
          },
        ],
      },
    });
    mockImap.fetchOne.mockResolvedValueOnce({ uid: 10, bodyParts: new Map([["2", Buffer.from("%PDF-1.4")]]) });
    const out = await provider.downloadAttachment("INBOX:10", "2");
    expect(out.filename).toBe("invoice.pdf");
    expect(out.mimeType).toBe("application/pdf");
    expect(out.data.toString()).toBe("%PDF-1.4");
  });

  // Regression for #14: imapflow stores the full Content-Type in node.type
  // ("text/plain"), not as separate type+subtype. Verify the body of a
  // multipart/alternative message is extracted in the real imapflow shape.
  it("readMessage extracts body from multipart/alternative in real imapflow bodyStructure shape", async () => {
    const { Readable } = await import("node:stream");
    mockImap.fetchAll.mockResolvedValue([{
      uid: 42,
      envelope: {
        from: [{ address: "sender@example.com", name: "Sender" }],
        to: [{ address: "me@example.com" }],
        subject: "Multipart subject",
        date: new Date("2026-03-27T10:00:00Z"),
      },
      flags: new Set(),
      bodyStructure: {
        type: "multipart/alternative",
        childNodes: [
          { part: "1", type: "text/plain", parameters: { charset: "utf-8" }, size: 12 },
          { part: "2", type: "text/html", parameters: { charset: "utf-8" }, size: 24 },
        ],
      },
    }]);
    mockImap.download.mockImplementation(async (_uid: any, part: string) => {
      if (part === "1") return { meta: {}, content: Readable.from([Buffer.from("Plain body!")]) };
      return { meta: {}, content: Readable.from([Buffer.from("<p>html</p>")]) };
    });

    const out = await provider.readMessage("INBOX:42");
    expect(out.body).toBe("Plain body!");
    expect(out.hasAttachments).toBe(false);
    expect(mockImap.download).toHaveBeenCalledWith(42, "1", expect.objectContaining({ uid: true }));
    const forwarded = await provider.readMessage("INBOX:42",{preferHtml:true});
    expect(forwarded.bodyIsHtml).toBe(true);
    expect(forwarded.body).toBe("<p>html</p>");
  });

  // Regression for #14: attachment MIME type should come from node.type as a full
  // Content-Type string ("application/pdf"), not "application/pdf/undefined".
  it("extractImapAttachments uses node.type as the full MIME type (imapflow shape)", async () => {
    mockImap.fetchAll.mockResolvedValue([{
      uid: 7,
      envelope: { from: [{ address: "a@x" }], to: [], subject: "with pdf", date: new Date(0) },
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/plain", parameters: { charset: "utf-8" } },
          {
            part: "2", type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "1.pdf" },
            size: 4096,
          },
        ],
      },
    }]);
    mockImap.download.mockResolvedValue({
      meta: {},
      content: (await import("node:stream")).Readable.from([Buffer.from("")]),
    });

    const out = await provider.readMessage("INBOX:7");
    expect(out.attachments).toHaveLength(1);
    expect(out.attachments[0].mimeType).toBe("application/pdf");
    expect(out.attachments[0].filename).toBe("1.pdf");
    expect(out.attachments[0].id).toBe("2");
  });

  // Regression for #16: downloadAttachment should accept the filename as well
  // as the IMAP part path. read_email renders attachments as "1.pdf (2)" so
  // users naturally pass "1.pdf".
  it("downloadAttachment accepts filename in addition to part path", async () => {
    mockImap.fetchOne.mockResolvedValueOnce({
      uid: 11,
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          { part: "1", type: "text/plain" },
          {
            part: "2", type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "1.pdf" },
            size: 8,
          },
        ],
      },
    });
    mockImap.fetchOne.mockResolvedValueOnce({ uid: 11, bodyParts: new Map([["2", Buffer.from("%PDF-1.4")]]) });
    const out = await provider.downloadAttachment("INBOX:11", "1.pdf");
    expect(out.filename).toBe("1.pdf");
    expect(out.mimeType).toBe("application/pdf");
    // Must fetch by part path "2", not by the filename
    expect(mockImap.fetchOne).toHaveBeenLastCalledWith(11, { bodyParts: ["2"] }, { uid: true });
  });

  // Regression for #16: unknown attachment id lists available filenames in the error.
  it("recognizes a single-part attachment and keeps its bytes out of the displayed body", async () => {
    const bodyStructure = { type: "text/plain", disposition: "attachment", size: 4, parameters: { name: "电子票.txt" } };
    mockImap.fetchAll.mockResolvedValue([{ uid: 4, envelope: {}, bodyStructure }]);
    const message = await provider.readMessage("INBOX:4");
    expect(message.body).toBe("");
    expect(message.attachments).toEqual([{ id: "1", filename: "电子票.txt", size: 4, mimeType: "text/plain" }]);
    expect(mockImap.download).not.toHaveBeenCalled();
  });

  it("rejects ambiguous filenames, truncated transfers and excessive sizes", async () => {
    const item = { part: "2", type: "application/pdf", disposition: "attachment", size: 15, parameters: { name: "发票.pdf" } };
    mockImap.fetchOne.mockResolvedValueOnce({ bodyStructure: { childNodes: [item, { ...item, part: "3" }] } });
    await expect(provider.downloadAttachment("INBOX:11", "发票.pdf")).rejects.toThrow(/Multiple/);
    mockImap.fetchOne.mockResolvedValueOnce({ bodyStructure: item })
      .mockResolvedValueOnce({ uid: 11, bodyParts: new Map([["2", Buffer.from("short")]]) });
    await expect(provider.downloadAttachment("INBOX:11", "2")).rejects.toThrow(/Incomplete/);
    mockImap.fetchOne.mockResolvedValueOnce({ bodyStructure: { ...item, size: 400_000_000 } });
    await expect(provider.downloadAttachment("INBOX:11", "2")).rejects.toThrow(/excessive/);
  });

  it("decodes quoted-printable attachment bytes without charset conversion", async () => {
    const encoded = Buffer.from("=FFx=3D");
    const part = { part: "2", type: "text/plain", disposition: "attachment", size: encoded.length,
      encoding: "quoted-printable", parameters: { name: "凭证.txt" } };
    mockImap.fetchOne.mockResolvedValueOnce({ bodyStructure: part })
      .mockResolvedValueOnce({ uid: 11, bodyParts: new Map([["2", encoded]]) });
    const result = await provider.downloadAttachment("INBOX:11", "凭证.txt");
    expect(result).toMatchObject({ filename: "凭证.txt", partId: "2", data: Buffer.from([255, 120, 61]) });
  });

  it("downloads the complete 78-octet part when a partial FETCH returns 79", async () => {
    const file = Buffer.from("票".repeat(19), "utf8");
    const whole = Buffer.from(file.toString("base64") + "\r\n");
    expect(whole.length).toBe(78);
    mockImap.fetchOne.mockImplementation(async (uid, query) => {
      if (query.bodyStructure) return { uid, bodyStructure: {
        part: "2", type: "text/plain", encoding: "base64", disposition: "attachment", size: 78,
      } };
      const section = query.bodyParts[0];
      // Some servers let partial reads cross the end of a section.
      const bytes = typeof section === "string" ? whole : Buffer.concat([whole, Buffer.from("x")]);
      return { uid, bodyParts: new Map([["2", bytes]]) };
    });
    const saved = await provider.downloadAttachment("INBOX:11", "2");
    expect(saved.data.equals(file)).toBe(true);
  });

  it.each([0, 4, 12])("rejects a complete section of %i octets when eight are declared", async actual => {
    const part = { part: "2", type: "text/plain", encoding: "base64", disposition: "attachment", size: 8 };
    mockImap.fetchOne.mockResolvedValueOnce({ uid: 11, bodyStructure: part })
      .mockResolvedValue({ uid: 11, bodyParts: new Map([["2", Buffer.alloc(actual, "A")]]) });
    await expect(provider.downloadAttachment("INBOX:11", "2")).rejects.toThrow(/Incomplete/);
  });

  it.each(["complete", "short", "long"])("checks the actual end of a %s part on an exact chunk boundary", async scenario => {
    const chunk = 256 * 1024, size = 2 * chunk;
    const data = Buffer.alloc(size + (scenario === "long" ? 1 : scenario === "short" ? -1 : 0), 92);
    const ranges: Array<[number, number]> = [];
    mockImap.fetchOne.mockImplementation(async (uid, query) => {
      if (query.bodyStructure) return { uid, bodyStructure: {
        part: "2", type: "application/octet-stream", disposition: "attachment", size,
      } };
      const { start, maxLength } = query.bodyParts[0];
      expect(maxLength).toBeLessThanOrEqual(chunk);
      ranges.push([start, maxLength]);
      return { uid, bodyParts: new Map([["2", data.subarray(start, start + maxLength)]]) };
    });
    const saved = provider.downloadAttachment("INBOX:11", "2");
    if (scenario === "complete") expect((await saved).data.equals(data)).toBe(true);
    else await expect(saved.then(() => undefined)).rejects.toThrow(/Incomplete/);
    expect(ranges.at(-1)).toEqual(scenario === "short" ? [size - 1, 2] : [size, 1]);
  });

  it("uses a unique localized unmarked drafts folder and refuses an ambiguous role", async () => {
    mockImap.list.mockResolvedValueOnce([{ path: "草稿箱" }]);
    await provider.createDraft([], "测试", "");
    expect(mockImap.append).toHaveBeenCalledWith("草稿箱", expect.any(Buffer), ["\\Draft"]);
    mockImap.list.mockResolvedValue([{ path: "草稿箱" }, { path: "Drafts" }]);
    await expect(provider.createDraft([], "", "")).rejects.toThrow(/Ambiguous/);
  });

  it("downloadAttachment lists available attachments when the id is unknown", async () => {
    mockImap.fetchOne.mockResolvedValue({
      uid: 12,
      bodyStructure: {
        type: "multipart/mixed",
        childNodes: [
          {
            part: "2", type: "application/pdf",
            disposition: "attachment",
            dispositionParameters: { filename: "real.pdf" },
            size: 4096,
          },
        ],
      },
    });

    await expect(provider.downloadAttachment("INBOX:12", "missing.pdf"))
      .rejects.toThrow(/not found.*real\.pdf/i);
  });

  // Regression for #15: non-ASCII queries that return empty from the server
  // should fall back to a client-side envelope scan.
  it("searchMessages falls back to client-side scan for non-ASCII queries when server returns empty", async () => {
    mockImap.mailbox.exists = 3;
    mockImap.search.mockResolvedValue([]); // server returns nothing for Cyrillic
    mockImap.fetch.mockImplementation(async function* () {
      yield { seq: 1, uid: 101, envelope: { from: [{ address: "a@x" }], subject: "invoice", to: [] } };
      yield { seq: 2, uid: 102, envelope: { from: [{ address: "b@x" }], subject: "Срочно: расчётного периода", to: [] } };
      yield { seq: 3, uid: 103, envelope: { from: [{ address: "c@x" }], subject: "newsletter", to: [] } };
    });
    mockImap.fetchAll.mockResolvedValue([
      {
        uid: 102,
        envelope: { from: [{ address: "b@x" }], to: [], subject: "Срочно: расчётного периода", date: new Date(0) },
        bodyStructure: { childNodes: [] },
      },
    ]);

    const results = await provider.searchMessages("расчётного");
    expect(results).toHaveLength(1);
    expect(results[0].subject).toContain("расчётного");
  });

  // Latin-only queries should NOT trigger the client-side scan even if the
  // server returns empty — server emptiness for Latin is legitimate.
  it("searchMessages does not fall back to client-side scan for ASCII queries", async () => {
    mockImap.search.mockResolvedValue([]);
    mockImap.fetchAll.mockResolvedValue([]);
    const results = await provider.searchMessages("invoice");
    expect(results).toEqual([]);
    expect(mockImap.fetch).not.toHaveBeenCalled();
  });
});

describe("ImapProvider untrusted-read lock support", () => {
  it("hasCorrespondedWith narrows with SEARCH, then requires an exact envelope address", async () => {
    const mockImap = createMockImapClient();
    const provider = new ImapProvider(mockImap as any, createMockTransport() as any, "test@example.com");
    mockImap.search.mockResolvedValue([1, 2]);
    mockImap.fetchAll.mockResolvedValueOnce([
      { uid: 1, envelope: { to: [{ address: "xfriend@example.net" }] } },
      { uid: 2, envelope: { from: [{ address: "FRIEND@example.net" }], to: [{ address: "o@example.org" }] } },
    ]);
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(true);
    expect(mockImap.getMailboxLock).toHaveBeenCalledWith("INBOX");
    expect(mockImap.search).toHaveBeenCalledWith({ or: [{ from: "friend@example.net" }, { to: "friend@example.net" }] }, { uid: true });
    expect(mockImap.fetchAll).toHaveBeenCalledWith([1, 2], expect.objectContaining({ envelope: true }), { uid: true });

    mockImap.fetchAll.mockResolvedValueOnce([{ uid: 1, envelope: { to: [{ address: "xfriend@example.net" }] } }]);
    expect(await provider.hasCorrespondedWith("friend@example.net")).toBe(false);
    mockImap.search.mockResolvedValue([]);
    expect(await provider.hasCorrespondedWith("nobody@example.net")).toBe(false);
    expect((provider as any).hasSentTo).toBeUndefined();
  });

  it("carries unfolded Authentication-Results headers as evidence", async () => {
    const mockImap = createMockImapClient();
    const provider = new ImapProvider(mockImap as any, createMockTransport() as any, "test@example.com");
    mockImap.search.mockResolvedValue([5]);
    const headers = Buffer.from("Authentication-Results: mx.example.com;\r\n\tdmarc=pass header.from=a.example\r\nAuthentication-Results: mx.other.example; dmarc=none\r\nSubject: x\r\n");
    mockImap.fetchAll.mockResolvedValue([{ uid: 5, envelope: { from: [{ address: "a@a.example" }], subject: "x" }, headers }]);
    const [inbox] = await provider.searchMessages("x", 20, "INBOX");
    expect(inbox.auth).toEqual({ authenticationResults: ["mx.example.com; dmarc=pass header.from=a.example", "mx.other.example; dmarc=none"] });
    expect(mockImap.fetchAll).toHaveBeenCalledWith([5], expect.objectContaining({ headers: ["authentication-results"] }), { uid: true });
    expect(mockImap.list).not.toHaveBeenCalled();
    mockImap.fetchAll.mockResolvedValue([{ uid: 5, envelope: { from: [{ address: "a@a.example" }] } }]);
    const [bare] = await provider.searchMessages("x", 20, "INBOX");
    expect(bare.auth).toEqual({ authenticationResults: [] });
  });

  it("sendDraft refuses anything outside the Drafts folder", async () => {
    const mockImap = createMockImapClient();
    const transport = createMockTransport();
    const provider = new ImapProvider(mockImap as any, transport as any, "test@example.com");
    mockImap.list.mockResolvedValue([{ path: "INBOX", specialUse: "\\Inbox" }, { path: "Drafts", specialUse: "\\Drafts" }]);
    await expect(provider.sendDraft("INBOX:42")).rejects.toThrow(/not in the Drafts folder \(Drafts\)/);
    expect(mockImap.fetchOne).not.toHaveBeenCalled();
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it("draftFingerprint covers the entire MIME version including a same-length body edit", async () => {
    const mockImap = createMockImapClient();
    const provider = new ImapProvider(mockImap as any, createMockTransport() as any, "test@example.com");
    revisionPages(mockImap, 7, [7]);
    let body = "abc";
    mockImap.fetchOne.mockImplementation(async (seq, query) => query.source
      ? { uid: 7, source: Buffer.from("Subject: Hi\r\n\r\n" + body) } : { seq, uid: seq === 1 ? 7 : 199 + seq });
    const base = await provider.draftFingerprint("Drafts:7");
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await provider.draftFingerprint("Drafts:7")).toBe(base);
    body = "xyz";
    expect(await provider.draftFingerprint("Drafts:7")).not.toBe(base);
  });
});
