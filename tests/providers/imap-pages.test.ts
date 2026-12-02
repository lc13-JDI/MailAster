import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { ImapProvider } from "../../src/providers/imap.js";

function mailbox() {
  const rows = [1,2,3,4].map(i => ({
    uid: 100*i, seq: i, internalDate: new Date(`2026-11-30T${12+i}:00:00Z`),
    envelope: { subject: "电子发票" + i, date: new Date("2026-11-29T01:00:00Z"), from: [{ address: "billing@example.com" }] },
    bodyStructure: { type: "multipart/alternative", childNodes: [{ type: "text/plain", part: "1" }] },
  }));
  const imap = Object.assign(new EventEmitter(), {
    mailbox: { uidValidity: 4n, exists: 4 },
    getMailboxLock: vi.fn(async () => ({ release() {} })),
    fetchAll: vi.fn(async (range: string | number[]) => {
      if (Array.isArray(range)) return rows.filter(r => range.includes(r.uid)).map(r => ({ seq: r.seq, uid: r.uid, flags: new Set(r.uid === 300 ? ["\\Seen"] : []) }));
      const [start,end] = range.split(":").map(Number); return rows.filter(r => r.seq >= start && r.seq <= end);
    }),
    fetchOne: vi.fn(async (uid: number) => rows.find(r => r.uid === uid)),
    search: vi.fn(async () => []),
  });
  return { imap, provider: new ImapProvider(imap as any, {} as any, "local@example.com", "local") };
}

describe("bounded IMAP search", () => {
  it("skips unsolicited FETCH fragments before sorting and paginating envelopes", async () => {
    const { provider, imap } = mailbox();
    const envelopes = await imap.fetchAll("1:4");
    imap.fetchAll.mockResolvedValueOnce([
      { seq: 4, flags: new Set(["\\Seen"]) },
      { seq: 4, uid: 400, flags: new Set() },
      { seq: 3, envelope: { subject: "unbound envelope" } },
      ...envelopes,
    ] as typeof envelopes);
    const page = await provider.searchPage({ limit: 2 });
    expect(page.messages.map(m => [m.subject, m.isRead])).toEqual([["电子发票4", false], ["电子发票3", true]]);
    expect(page.scanned).toBe(2);
    expect(page.uidRange).toEqual([300, 400]);
    expect(page.next).toMatch(/\.300$/);
  });
  it("filters decoded subjects and internal receipt timestamps across pages without losing a match", async () => {
    const { provider, imap } = mailbox();
    const filter = { query: "发票", sender: "billing", since:"2026-11-30T22:00:00+08:00", before:"2026-12-01T00:00:00+08:00", limit: 1 };
    const first = await provider.searchPage(filter);
    expect(first.messages.map(m=>m.subject)).toEqual(["电子发票3"]);
    expect(first.messages[0]).toMatchObject({
      hasAttachments: false,
      isRead: true,
      date: "2026-11-30T15:00:00.000Z",
      headerDate: "2026-11-29T01:00:00.000Z",
    });
    const second = await provider.searchPage({ ...filter, cursor: first.next! });
    expect(second.messages.map(m=>m.subject)).toEqual(["电子发票2"]);
    expect(second.messages[0].isRead).toBe(false);
    expect(imap.fetchOne).toHaveBeenCalledWith(300, { uid:true }, { uid:true });
    await expect(provider.searchPage({ ...filter, sender: "other", cursor: first.next! })).rejects.toThrow(/cursor/i);
    imap.mailbox.uidValidity++;
    await expect(provider.searchPage({ ...filter, cursor: first.next! })).rejects.toThrow(/cursor/i);
  });
  it("requires a timezone for clock times and rejects reversed intervals", async () => {
    const { provider } = mailbox();
    await expect(provider.searchPage({ since:"2026-11-01T00:00:00" })).rejects.toThrow(/timezone/i);
    await expect(provider.searchPage({ since:"2026-12-01", before:"2026-11-01" })).rejects.toThrow(/before/);
  });
  it("refuses to pair a search page with flags from a new UIDVALIDITY", async () => {
    const { provider, imap } = mailbox();
    const envelopes = await imap.fetchAll("1:4");
    imap.fetchAll.mockImplementationOnce(async () => {
      imap.mailbox.uidValidity++;
      return envelopes;
    });
    await expect(provider.searchPage({})).rejects.toThrow(/uidvalidity/i);
  });
});
