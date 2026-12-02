import { EventEmitter } from "node:events";
import { ImapFlow } from "imapflow";
import { describe, expect, it, vi } from "vitest";
import { ImapProvider } from "../../src/providers/imap.js";
import { encodeImapId } from "../../src/providers/imap-id.js";

const uid = 81;
const id = encodeImapId("test-account", "INBOX", "5", uid, false);
const envelope = { subject: "Original subject", from: [{ address: "sender@example.com" }] };
const meta = { seq: 3, uid, envelope, bodyStructure: { type: "application/pdf" } };
const seen = new Set(["\\Seen"]);
const unseen = new Set<string>();

function client(rows: object[]) {
  const mailbox = { exists: 9, uidValidity: 5n };
  const imap = Object.assign(new EventEmitter(), {
    mailbox, getMailboxLock: vi.fn(async () => ({ release() {} })),
    fetchOne: ImapFlow.prototype.fetchOne, run: vi.fn(async () => ({ list: rows })),
    fetchAll: vi.fn(async () => rows), download: vi.fn(),
    messageFlagsAdd: vi.fn(async () => true),
  });
  const provider = new ImapProvider(imap as unknown as ImapFlow, {} as never, "reader@example.com", "test-account");
  return { provider, imap };
}

describe("read status from the addressed UID", () => {
  it("preserves the target envelope and verifies STORE after an unrelated FLAGS notification", async () => {
    const { provider } = client([{ seq: 9, flags: unseen }, { ...meta, flags: seen }]);
    expect(await provider.readMessage(id)).toMatchObject({ subject: envelope.subject, isRead: true });
    await expect(provider.markRead(id, true)).resolves.toBeUndefined();
  });

  it("joins complementary UID and FLAGS in either order at one stable sequence position", async () => {
    for (const rows of [[meta, { seq: 3, flags: seen }], [{ seq: 3, flags: seen }, meta]]) {
      const { provider } = client(rows);
      expect(await provider.readMessage(id)).toMatchObject({ subject: envelope.subject, isRead: true });
      await expect(provider.markRead(id, true)).resolves.toBeUndefined();
    }
  });

  it("treats the server's system flag spelling case-insensitively", async () => {
    const { provider } = client([{ ...meta, flags: new Set(["\\SEEN"]) }, { seq: 3, flags: seen }]);
    expect((await provider.readMessage(id)).isRead).toBe(true);
    await expect(provider.markRead(id, true)).resolves.toBeUndefined();
  });

  it("keeps an intact envelope but never reports conflicting flags, another UID's flags or a renumbered fragment", async () => {
    for (const extra of [[{ seq: 9, uid: 10, flags: seen }], [{ seq: 3, uid: 10, flags: seen }],
      [{ seq: 3, flags: seen }, { seq: 3, flags: unseen }], [{ seq: 3, flags: seen }]]) {
      const rows = [meta, ...extra];
      const { provider, imap } = client(rows);
      if (extra.length === 1 && !("uid" in extra[0]) && extra[0].seq === 3) {
        imap.fetchAll.mockImplementation(async () => { imap.emit("expunge", { seq: 2 }); return rows; });
      }
      expect(await provider.readMessage(id)).toMatchObject({ subject: envelope.subject, isRead: undefined });
      await expect(provider.markRead(id, true)).rejects.toThrow(/verify/);
    }
  });

  it("rejects a mailbox generation change during STORE before accepting the reused UID's flags", async () => {
    const { provider, imap } = client([{ ...meta, flags: seen }]);
    imap.messageFlagsAdd.mockImplementation(async () => { imap.mailbox.uidValidity = 6n; return true; });
    await expect(provider.markRead(id, true)).rejects.toThrow(/UIDVALIDITY/);
  });
});
