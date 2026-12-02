import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { FetchQueryObject, ImapFlow } from "imapflow";
import { ImapProvider } from "../../src/providers/imap.js";
import { encodeImapId } from "../../src/providers/imap-id.js";
import { prepareDelivery } from "../../src/providers/delivery.js";

const sent = "Sent", account = "synthetic-account";
function setup() {
  const sender = "mailaster-protocol-fixture@qq.com";
  const message = prepareDelivery(Buffer.from("Subject: private subject\r\n\r\nprivate body"),sender,["peer@example.com"],"qq");
  const rewritten = "<rewritten@example.com>";
  const raw = Buffer.from("From: " + sender + "\r\nMessage-ID: " + rewritten +
    "\r\nX-MailAster-Delivery-ID: " + message.archiveId + "\r\n\r\n");
  const box = {path:sent, uidValidity:31n, exists:1, uidNext:8, readOnly:true};
  const candidate = encodeImapId(account,sent,"31",7,false);
  const imap = Object.assign(new EventEmitter(),{
    mailbox:box,
    list:vi.fn(async () => [{path:sent,specialUse:"\\Sent"}]),
    getMailboxLock:vi.fn(async () => ({release:vi.fn()})), append:vi.fn(), messageFlagsSet:vi.fn(),
    mailboxOpen:vi.fn(async () => (imap.mailbox = {...imap.mailbox})),
    fetchAll:vi.fn(async (_range:unknown,query:FetchQueryObject) => [{
      seq:1,uid:7,flags:new Set<string>(),headers:query.headers === true ? raw : Buffer.from("\r\n"),
      ...(query.envelope ? {envelope:{messageId:message.messageId}} : {}),
    }]),
  });
  const provider = new ImapProvider(imap as unknown as ImapFlow,{} as any,sender,account);
  return {message,candidate,provider,imap,box};
}

describe("read-only Sent diagnostics", () => {
  it("distinguishes the selected raw header, projected fields and ENVELOPE without returning values", async () => {
    const {message,candidate,provider,imap} = setup();
    const report = await provider.inspectArchive(message,candidate);
    expect(report).toMatchObject({scan:{result:"matched",matches:1},candidateSnapshot:"separate",
      candidate:{result:"observed",flags:"active",envelope:"same",
        raw:{complete:true,messageId:"different",marker:"same",markers:1},
        projected:{messageId:"absent",marker:"absent",markers:0}}});
    expect(JSON.stringify(report)).not.toMatch(/@|private|X-MailAster|synthetic-account/);
    expect(JSON.stringify(report)).not.toContain(message.archiveId);
    expect(imap.getMailboxLock.mock.calls).toEqual([[sent,{readOnly:true}],[sent,{readOnly:true}]]);
    expect(imap.append).not.toHaveBeenCalled();
    expect(imap.messageFlagsSet).not.toHaveBeenCalled();
  });

  it("rejects other-account and other-folder handles; a stale UIDVALIDITY cannot select a replacement", async () => {
    const {message,provider,imap} = setup();
    for (const id of [encodeImapId("other",sent,"31",7,false),encodeImapId(account,"INBOX","31",7,false)]) {
      await expect(provider.inspectArchive(message,id)).rejects.toThrow();
    }
    expect(imap.getMailboxLock).not.toHaveBeenCalled();
    const stale = encodeImapId(account,sent,"30",7,false);
    expect(await provider.inspectArchive(message,stale)).toMatchObject({scan:{result:"matched"},candidate:{result:"generation-changed"}});
    expect(imap.fetchAll.mock.calls.filter(([range]) => Array.isArray(range))).toHaveLength(0);
  });

  it("preserves incomplete UID/FLAGS evidence and does not mix generations or unrelated UID rows", async () => {
    const {message,candidate,provider,imap} = setup();
    const fetch = imap.fetchAll.getMockImplementation()!;
    imap.fetchAll.mockImplementation(async (range,query) => {
      const rows = await fetch(range,query);
      return Array.isArray(range) ? rows.map(row => ({...row,flags:undefined})) as typeof rows : rows;
    });
    expect(await provider.inspectArchive(message,candidate)).toMatchObject({candidate:{result:"observed",flags:"unavailable",raw:{marker:"same"}}});
    imap.fetchAll.mockImplementation(async (range,query) => {
      const rows = await fetch(range,query);
      return Array.isArray(range) ? rows.map(row => ({...row,uid:999})) : rows;
    });
    expect(await provider.inspectArchive(message,candidate)).toMatchObject({candidate:{result:"uid-unconfirmed"}});
    imap.fetchAll.mockImplementation(async (range,query) => {
      if (Array.isArray(range) && Array.isArray(query.headers)) imap.mailbox.uidValidity = 32n;
      return fetch(range,query);
    });
    expect(await provider.inspectArchive(message,candidate)).toMatchObject({candidate:{result:"snapshot-changed"}});
  });
});
