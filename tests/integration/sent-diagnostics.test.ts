import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import { startMailboxFixture } from "./fixture-environment.mjs";
import { ImapProvider } from "../../src/providers/imap.js";
import { prepareDelivery } from "../../src/providers/delivery.js";
import { encodeImapId } from "../../src/providers/imap-id.js";

it("examines one synthetic Sent UID, preserves the unread flag and leaves SMTP idle", async () => {
  const fixture = await startMailboxFixture();
  const ports = JSON.parse(readFileSync(join(fixture.env.MAILASTER_CONFIG_DIR,"fixture-ports.json"),"utf8"));
  const imap = new ImapFlow({host:"127.0.0.1",port:ports.imap,secure:true,logger:false,
    tls:{ca:readFileSync(fixture.env.NODE_EXTRA_CA_CERTS)},auth:{user:"copy@example.com",pass:"synthetic-fixture-only"}});
  try {
    await imap.connect();
    const identity = prepareDelivery(Buffer.from("Subject: synthetic diagnostic\r\n\r\nfixture body"),
      "mailaster-protocol-fixture@qq.com",["receiver@example.com"],"qq");
    const stored = identity.raw.toString().replace(identity.messageId,"<fixture-rewrite@example.com>");
    const append = await imap.append("Sent",stored,[]);
    if (!append || !append.uid || !append.uidValidity) throw Error("No fixture UID");
    const handle = encodeImapId("bound-copy","Sent",String(append.uidValidity),append.uid,false);
    const provider = new ImapProvider(imap,{} as any,"copy@example.com","bound-copy");
    const report = await provider.inspectArchive(identity,handle);
    expect(report).toMatchObject({scan:{result:"matched",matches:1},candidate:{result:"observed",flags:"active",envelope:"different",
      raw:{complete:true,marker:"same",messageId:"different"},projected:{complete:true,marker:"same",messageId:"different"}}});
    expect(JSON.stringify(report)).not.toMatch(/@|fixture body|synthetic diagnostic/);
    const lock = await imap.getMailboxLock("Sent",{readOnly:true});
    try {
      const rows = await imap.fetchAll("1:*",{uid:true,flags:true});
      expect(rows).toHaveLength(1);
      expect(rows[0].uid).toBe(append.uid);
      expect(rows[0].flags?.has("\\Seen")).toBe(false);
    } finally { lock.release(); }
    expect((await fixture.control({})).deliveries).toHaveLength(0);
  } finally { imap.close(); await fixture.close(); }
});
