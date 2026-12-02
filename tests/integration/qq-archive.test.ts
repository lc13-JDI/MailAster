import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { prepareDelivery } from "../../src/providers/delivery.js";
import { archiveSentCopy } from "../../src/providers/sent-archive.js";
import { startMailboxFixture } from "./fixture-environment.mjs";

it("verifies a QQ Sent header after the store rewrites Message-ID, without APPEND or SMTP", async () => {
  const fixture = await startMailboxFixture();
  const ports = JSON.parse(readFileSync(join(fixture.env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
  const imap = new ImapFlow({ host: "127.0.0.1", port: ports.imap, secure: true, logger: false,
    tls: { ca: readFileSync(fixture.env.NODE_EXTRA_CA_CERTS) },
    auth: { user: "copy@example.com", pass: "synthetic-fixture-only" } });
  try {
    await imap.connect();
    const message = prepareDelivery(Buffer.from("Subject: synthetic archive\r\n\r\nbody"), "mailaster-protocol-fixture@qq.com", ["receiver@example.com"], "qq");
    const changed = message.raw.toString().replace(message.messageId, "<server-generated@example.com>");
    await imap.append("Sent", changed);
    const different = prepareDelivery(Buffer.from("Subject: synthetic archive\r\n\r\nbody"), "mailaster-protocol-fixture@qq.com", ["receiver@example.com"], "qq");
    const stripped = different.raw.toString().replace(different.messageId, "<second-server-id@example.com>").replace(/^X-MailAster-Delivery-ID:[^\r\n]*\r\n/im, "");
    await imap.append("Sent", stripped);
    expect(await archiveSentCopy(imap, "Sent", message, "server")).toBe(true);
    expect(await archiveSentCopy(imap, "Sent", different, "server")).toBe(false);
    expect((await imap.search({ all: true }, { uid: true }) || []).length).toBe(2);
    expect((await fixture.control({})).deliveries).toHaveLength(0);
  } finally { imap.close(); await fixture.close(); }
});
