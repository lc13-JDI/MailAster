import { describe, expect, it } from "vitest";
import { prepareDelivery } from "../../src/providers/delivery.js";
import { checkDraftRecipients, draftRecipients } from "../../src/providers/headers.js";

describe("recipients from stored MIME", () => {
  const raw = (fields: string[]) => Buffer.from([...fields, "", "body"].join("\r\n"));

  it("unfolds, decodes, and keeps visible and blind mailboxes in their original fields", () => {
    const source = raw(['To: "Doe, J" <one@example.com>,', ' two@example.com',
      "Cc: =?utf-8?B?5byg5LiJ?= <three@example.com>", "Bcc: four@example.com"]);
    const reviewed = { to:['"Doe, J" <one@example.com>', 'two@example.com'], cc:['张三 <three@example.com>'], bcc:['four@example.com'] };
    expect(draftRecipients(source)).toEqual(reviewed);
    expect(() => checkDraftRecipients(source, reviewed)).not.toThrow();
    expect(() => checkDraftRecipients(source, {...reviewed,cc:reviewed.bcc,bcc:reviewed.cc})).toThrow(/different recipients/i);
    expect(() => checkDraftRecipients(source, {...reviewed,cc:["Other <three@example.com>"]})).toThrow(/different recipients/i);
  });

  it("keeps Bcc-only drafts private and allows genuinely empty recipient fields", () => {
    expect(draftRecipients(raw(["To: undisclosed-recipients:;", "Bcc: hidden@example.com"]))).toEqual({
      to:[], cc:[], bcc:["hidden@example.com"],
    });
    expect(draftRecipients(raw(["From: one@example.com", "To: "]))).toEqual({to:[],cc:[],bcc:[]});
  });

  it.each([
    Buffer.from("To: one@example.com\r\n"), raw(["To: ", "tO: hidden@example.com"]),
    raw(["To: <one@example.com> <two@example.com>"]), raw(["Bcc :hidden@example.com"]),
    raw(["To: one@example.com", "Bcc: =?utf-8?Q?other=40example.com?= <hidden@example.com>"]),
  ])("refuses an incomplete or ambiguous recipient header", (source) => {
    expect(() => draftRecipients(source)).toThrow();
  });
});

describe("MIME bytes prepared for SMTP DATA", () => {
  it("generates a fresh QQ delivery UUID and removes all copies supplied by the draft", () => {
    const source = Buffer.from("Subject: sample\r\nX-MailAster-Delivery-ID: from-draft\r\nx-mailaster-delivery-id:\r\n folded-draft\r\n\r\nbody");
    const queued = prepareDelivery(source, "mailaster-protocol-fixture@qq.com", ["receiver@example.com"], "qq");
    expect(queued.archiveId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(queued.raw.toString().match(/^X-MailAster-Delivery-ID: (.+)$/gim)).toEqual(["X-MailAster-Delivery-ID: " + queued.archiveId]);
    expect(queued.raw.toString()).not.toMatch(/from-draft|folded-draft/);
    expect(prepareDelivery(source, "mailaster-protocol-fixture@qq.com", ["receiver@example.com"], "qq").archiveId).not.toBe(queued.archiveId);
    expect(prepareDelivery(source, "mailaster-protocol-fixture@qq.com", ["receiver@example.com"], "fudan").archiveId).toBeUndefined();
    const other = prepareDelivery(source, "sender@example.com", ["receiver@example.com"], "qq");
    expect(other.archiveId).toBeUndefined();
    expect(other.raw.toString()).not.toMatch(/X-MailAster-Delivery-ID:/i);
  });
  it.each([
    ["unterminated", "final", "final\r\n"],
    ["already terminated", "final\r\n", "final\r\n"],
    ["trailing blank lines", "final\r\n\r\n", "final\r\n\r\n"],
    ["empty body", "", ""],
    ["LF-only and dot-leading lines", "one\n.two\n", "one\r\n.two\r\n"],
    ["trailing CR and non-ASCII octets", "\xff\rinner\r", "\xff\rinner\r\n"],
  ])("binds the reviewed bytes to their delivered line endings: %s", (_label, original, expected) => {
    const source = Buffer.from("From: sender@example.com\r\nSubject: fixture\r\n\r\n" + original, "latin1");
    const { raw } = prepareDelivery(source, "sender@example.com", ["receiver@example.com"]);
    expect(raw.subarray(raw.indexOf("\r\n\r\n") + 4)).toEqual(Buffer.from(expected, "latin1"));
  });
});
