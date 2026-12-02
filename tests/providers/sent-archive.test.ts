import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { ImapProvider } from "../../src/providers/imap.js";
import { prepareDelivery } from "../../src/providers/delivery.js";
import { scanSentArchive } from "../../src/providers/sent-archive.js";

const id = "<delivery@example.com>";
const sent = "已发送";
const message = { messageId: id, raw: Buffer.from("synthetic accepted message"), envelope: { from: "sender@example.com", to: [] } };

function row(seq: number, value = `<other-${seq}@example.com>`) {
  return { seq, uid: seq * 3, flags: new Set<string>(), headers: Buffer.from(`Message-ID: ${value}\r\n\r\n`) };
}

function setup(count = 2) {
  const box = { exists: count, uidValidity: 32n, uidNext: count * 3 + 1, readOnly: false, path: sent };
  const rows = Array.from({ length: count }, (_, i) => row(i + 1));
  const imap = Object.assign(new EventEmitter(), {
    mailbox: box,
    list: vi.fn(async () => [{ specialUse: "\\Sent", path: sent }]),
    getMailboxLock: vi.fn(async (_folder: string, options?: { readOnly?: boolean }) => {
      box.readOnly = !!options?.readOnly;
      return { release: vi.fn() };
    }),
    mailboxOpen: vi.fn(async (_folder: string, options: { readOnly: boolean }) => {
      imap.mailbox = { ...box, readOnly: options.readOnly };
      return imap.mailbox;
    }),
    search: vi.fn(async (): Promise<number[]> => []),
    fetchAll: vi.fn(async (range: string | number, _fields?: { headers: boolean | string[] }) => {
      if (typeof range === "number") return rows.filter(r => r.uid === range);
      const [start, end] = range.split(":").map(Number);
      const page = rows.filter(r => r.seq >= start && r.seq <= end);
      // Untagged FETCH responses need not arrive in message sequence order.
      return [...page.filter(r => r.seq % 2 === 1), ...page.filter(r => r.seq % 2 === 0)];
    }),
    append: vi.fn(async () => ({ uid: box.uidNext })),
    noop: vi.fn(async () => {}),
  });
  return { imap, box, rows, provider: new ImapProvider(imap as any, {} as any, "sender@example.com") };
}

describe("IMAP Sent copy verification", () => {
  const prepareQq = () => prepareDelivery(Buffer.from("Subject: sample\r\n\r\nbody"), "mailaster-protocol-fixture@qq.com", ["receiver@example.com"], "qq");
  const copyHeaders = (marker: string) => Buffer.from("Message-ID: <replacement@example.com>\r\nX-MailAster-Delivery-ID: " + marker + "\r\n\r\n");

  it("reports only read-only scan progress and rejects inconsistent frozen identities before selecting Sent", async () => {
    const { imap, rows } = setup(2);
    const wire = prepareQq();
    for (const expected of [
      { messageId: "invalid" }, { ...wire, messageId: "<other@qq.com>" }, { ...wire, raw: undefined },
      { ...wire, raw: Buffer.from("Message-ID: " + wire.messageId + "\r\n\r\nbody") },
    ]) {
      await expect(scanSentArchive(imap as any, sent, expected)).resolves.toEqual({ stage: "identity", result: "incomplete", pages: 0, matches: 0 });
    }
    expect(imap.getMailboxLock).not.toHaveBeenCalled();
    rows[0].headers = copyHeaders(wire.archiveId!);
    await expect(scanSentArchive(imap as any, sent, wire)).resolves.toEqual({ stage: "headers", result: "matched", pages: 1, matches: 1 });
    rows[1].headers = rows[0].headers;
    await expect(scanSentArchive(imap as any, sent, wire)).resolves.toEqual({ stage: "headers", result: "conflict", pages: 1, matches: 2 });
    expect(imap.append).not.toHaveBeenCalled();
  });
  it.each(["omitted", "truncated"])("uses a stored header even when the server returns %s projected fields", async fault => {
    const { imap, rows, provider } = setup(1);
    const wire = prepareQq();
    rows[0].headers = copyHeaders(wire.archiveId!);
    imap.fetchAll.mockImplementation(async (_range, fields) => fields?.headers === true ? rows : rows.map(row => ({
      ...row, headers: fault === "omitted" ? Buffer.from("\r\n") : row.headers.subarray(0, -2),
    })));
    expect(await provider.archiveDelivery(wire, "server")).toBe(true);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("ignores case variants of the IMAP deleted flag for original IDs and delivery markers", async () => {
    const { rows, provider, imap } = setup(1);
    const wire = prepareQq();
    rows[0].flags.add("\\dElEtEd");
    rows[0].headers = copyHeaders(wire.archiveId!);
    expect(await provider.archiveDelivery(wire, "server")).toBe(false);
    rows[0].headers = row(1, id).headers;
    expect(await provider.archiveDelivery(message, "server")).toBe(false);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("accepts a unique original QQ Message-ID after marker removal, and refuses conflicting evidence", async () => {
    const { rows, provider, imap } = setup(2);
    const wire = prepareQq();
    rows[0].headers = row(1, wire.messageId).headers;
    expect(await provider.archiveDelivery(wire, "server")).toBe(true);
    rows[1].headers = row(2, wire.messageId).headers;
    await expect(provider.archiveDelivery(wire, "server")).rejects.toThrow(/multiple active/i);
    rows[1].headers = copyHeaders(wire.archiveId!);
    await expect(provider.archiveDelivery(wire, "server")).rejects.toThrow(/multiple active/i);
    rows[1].headers = row(2).headers;
    rows[0].headers = Buffer.from("Message-ID: " + wire.messageId + "\r\nX-MailAster-Delivery-ID: conflicting\r\n\r\n");
    await expect(provider.archiveDelivery(wire, "server")).rejects.toThrow(/conflicting/i);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("holds conflicting marker copies across pages and ignores a deleted copy", async () => {
    const { rows, provider, imap } = setup(260);
    const wire = prepareQq();
    rows[0].headers = rows[259].headers = copyHeaders(wire.archiveId!);
    await expect(provider.archiveDelivery(wire, "server")).rejects.toThrow(/multiple active/i);
    rows[0].flags.add("\\Deleted");
    expect(await provider.archiveDelivery(wire, "server")).toBe(true);
    rows[259].flags.add("\\Deleted");
    expect(await provider.archiveDelivery(wire, "server")).toBe(false);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("requires a whole marked field and unique Message-ID in a complete header subset", async () => {
    const { rows, provider, imap } = setup(1);
    const wire = prepareQq();
    rows[0].headers = copyHeaders(wire.archiveId + "-suffix");
    expect(await provider.archiveDelivery(wire, "server")).toBe(false);
    for (const extra of ["X-MailAster-Delivery-ID: other", "Message-ID: <other@example.com>"]) {
      rows[0].headers = Buffer.from(extra + "\r\n" + copyHeaders(wire.archiveId!).toString());
      await expect(provider.archiveDelivery(wire, "server")).rejects.toThrow(/conflicting/i);
    }
    rows[0].headers = copyHeaders(wire.archiveId!).subarray(0, -2);
    await expect(provider.archiveDelivery(wire, "server")).rejects.toThrow(/verify/i);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("does not infer new marker evidence from a legacy wire or a marker outside the original headers", async () => {
    const { rows, provider, imap } = setup(1);
    const wire = prepareQq();
    rows[0].headers = copyHeaders(wire.archiveId!);
    expect(await provider.archiveDelivery({ ...wire, archiveId: undefined }, "server")).toBe(false);
    for (const raw of [
      Buffer.from("Subject: old\r\n\r\nX-MailAster-Delivery-ID: " + wire.archiveId),
      Buffer.concat([Buffer.from("X-MailAster-Delivery-ID: other\r\n"), wire.raw]),
    ]) await expect(provider.archiveDelivery({ ...wire, raw }, "server")).rejects.toThrow(/verify/i);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("accepts only the whole selected Message-ID field in a verified index hit", async () => {
    const { imap, rows, provider } = setup();
    rows[1].headers = Buffer.from(`mEsSaGe-Id:\r\n\t${id}\r\n\r\n`);
    imap.search.mockResolvedValue([rows[1].uid]);
    expect(await provider.archiveDelivery(message, "server")).toBe(true);
    expect(imap.getMailboxLock).toHaveBeenCalledWith(sent, { readOnly: true });
    expect(imap.fetchAll).toHaveBeenCalledExactlyOnceWith(rows[1].uid, { uid: true, flags: true, headers: true }, { uid: true });
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("combines an indexed UID's split flags and header without scanning other messages", async () => {
    const { imap, rows, provider } = setup(2);
    const candidate = row(2, id);
    imap.search.mockResolvedValueOnce([candidate.uid]);
    // The entire UID FETCH is collected before matching, including a
    // separate untagged FLAGS response if supplied.
    imap.fetchAll.mockResolvedValueOnce([
      { seq: 2, uid: candidate.uid, flags: candidate.flags },
      { seq: 2, uid: candidate.uid, headers: candidate.headers },
    ] as typeof rows);
    expect(await provider.archiveDelivery(message, "server")).toBe(true);
    expect(imap.fetchAll).toHaveBeenCalledTimes(1);
  });

  it.each(["empty", "wrong", "rejected"])("finds an existing copy when HEADER search is %s", async hint => {
    const { imap, rows, provider } = setup(260);
    rows[129] = row(130, id);
    if (hint === "wrong") imap.search.mockResolvedValue([rows[259].uid]);
    if (hint === "rejected") imap.search.mockRejectedValue(new Error("NO HEADER search"));
    expect(await provider.archiveDelivery(message, "append")).toBe(true);
    expect(imap.fetchAll.mock.calls.map(c => c[0]).filter(range => typeof range === "string")).toEqual(["133:260", "5:132"]);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("keeps missing server copies pending and only appends after checking the entire folder", async () => {
    const { imap, rows, provider } = setup(129);
    imap.search.mockResolvedValue([rows[0].uid]);
    rows[0] = row(1, `<prefix-${id.slice(1)}`);
    rows[1] = row(2, id.toUpperCase());
    rows[128].headers = Buffer.from("Subject: Message-ID: <delivery@example.com>\r\n\r\n");
    expect(await provider.archiveDelivery(message, "server")).toBe(false);
    expect(imap.append).not.toHaveBeenCalled();
    expect(await provider.archiveDelivery(message, "append")).toBe(true);
    expect(imap.fetchAll.mock.calls.map(c => c[0])).toEqual([3, "2:129", "1:1", 3, "2:129", "1:1"]);
    expect(imap.append).toHaveBeenCalledExactlyOnceWith(sent, message.raw, ["\\Seen"]);
  });

  it.each(["read-write", "reused", "other-folder", "changed-validity"])("refuses a %s EXAMINE result before any archive check", async fault => {
    const { imap, provider, box } = setup(0);
    imap.mailboxOpen.mockImplementationOnce(async () => {
      if (fault !== "reused") imap.mailbox = { ...box, readOnly: fault !== "read-write", path: fault === "other-folder" ? "INBOX" : sent,
        uidValidity: fault === "changed-validity" ? box.uidValidity + 1n : box.uidValidity };
      return imap.mailbox;
    });
    await expect(provider.archiveDelivery(message, "server")).rejects.toThrow();
    expect(imap.search).not.toHaveBeenCalled();
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("accepts an untagged access mode only after an explicit fresh EXAMINE", async () => {
    const { imap, rows, provider, box } = setup(1);
    rows[0] = row(1, id);
    imap.mailboxOpen.mockImplementationOnce(async () => {
      imap.mailbox = { ...box };
      Reflect.deleteProperty(imap.mailbox, "readOnly");
      return imap.mailbox;
    });
    expect(await provider.archiveDelivery(message, "server")).toBe(true);
    expect(imap.mailboxOpen).toHaveBeenCalledExactlyOnceWith(sent, { readOnly: true });
    expect(imap.append).not.toHaveBeenCalled();
  });

  it.each(["exists", "flags"])("checks for a %s update between a complete negative scan and APPEND", async event => {
    const { imap, provider } = setup(0);
    imap.noop.mockImplementationOnce(async () => { imap.emit(event, { path: sent }); });
    await expect(provider.archiveDelivery(message, "append")).rejects.toThrow();
    expect(imap.append).not.toHaveBeenCalled();
  });

  it.each([undefined, 7])("refuses an unexplained UIDNEXT change from %s even with an exact indexed copy", async initial => {
    const { imap, box, rows, provider } = setup(2);
    Object.assign(box, { uidNext: initial });
    rows[1] = row(2, id);
    imap.search.mockResolvedValueOnce([rows[1].uid]);
    imap.fetchAll.mockImplementationOnce(async () => {
      box.uidNext = 80;
      return [rows[1]];
    });
    await expect(provider.archiveDelivery(message, "append")).rejects.toThrow(/verify/);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it("finds the already stored copy on repair after the APPEND acknowledgement was lost", async () => {
    const { imap, box, rows, provider } = setup(0);
    imap.append.mockImplementationOnce(async () => {
      rows.push(row(1, id));
      box.exists = 1;
      box.uidNext = 4;
      throw new Error("lost IMAP acknowledgement");
    });
    await expect(provider.archiveDelivery(message, "append")).rejects.toThrow(/lost IMAP/);
    expect(await provider.archiveDelivery(message, "append")).toBe(true);
    expect(imap.append).toHaveBeenCalledTimes(1);
  });

  it("does not count a wrong UID from an indexed FETCH or a deleted copy", async () => {
    const { imap, rows, provider } = setup(2);
    rows[1] = row(2, id);
    rows[1].flags.add("\\Deleted");
    imap.search.mockResolvedValueOnce([rows[0].uid]);
    imap.fetchAll.mockResolvedValueOnce([{ ...rows[1], flags: new Set() }]);
    expect(await provider.archiveDelivery(message, "server")).toBe(false);
    expect(imap.fetchAll).toHaveBeenCalledTimes(2);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it.each(["missing-row", "duplicate-seq", "inverted-uid", "no-headers", "empty-header", "partial-headers", "unexpected-body", "duplicate-id", "expunge", "uidvalidity"])(
    "keeps a %s scan pending without appending", async fault => {
      const { imap, box, rows, provider } = setup();
      if (fault === "missing-row") rows.pop();
      if (fault === "duplicate-seq") rows[1].seq = rows[0].seq;
      if (fault === "inverted-uid") rows[0].uid = rows[1].uid + 1;
      if (fault === "no-headers") delete (rows[0] as any).headers;
      if (fault === "empty-header") rows[0].headers = Buffer.from("\r\n");
      if (fault === "partial-headers") rows[0].headers = Buffer.from("Message-ID: <other@example");
      if (fault === "unexpected-body") rows[0].headers = Buffer.from("Subject: fixture\r\n\r\n continuation\r\nMessage-ID: " + id + "\r\n\r\n");
      if (fault === "duplicate-id") rows[0].headers = Buffer.from(`Message-ID: ${id}\r\nMessage-ID: <other@example.com>\r\n\r\n`);
      if (fault === "expunge" || fault === "uidvalidity") imap.fetchAll.mockImplementationOnce(async () => {
        if (fault === "expunge") imap.emit("expunge", { path: sent, seq: 1 });
        else box.uidValidity++;
        return rows;
      });
      await expect(provider.archiveDelivery(message, "append")).rejects.toThrow();
      expect(imap.append).not.toHaveBeenCalled();
    });
});
