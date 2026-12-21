import { configureInternalSending } from "../legacy-policy.js";
import { AccountManager } from "../../src/accounts.js";
import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startMailboxFixture } from "./fixture-environment.mjs";
import { verifyEditedReply } from "./real-reply-draft.mjs";
import { decodeImapId } from "../../src/providers/imap-id.js";

it("delivers the edited reply to its original peer once and resumes the same proof without writing again", async () => {
  const fixture = await startMailboxFixture();
  try {
    const configDir = fixture.env.MAILASTER_CONFIG_DIR;
    const accountFile = join(configDir, "accounts.json");
    const settings = JSON.parse(readFileSync(accountFile, "utf8"));
    for (const [alias, preset] of Object.entries({ sender: "fudan", receiver: "qq", copy: "163" })) {
      Object.assign(settings.accounts[alias], { accountId: randomUUID(), credentialRef: randomUUID(), preset, sentArchive: "server" });
    }
    writeFileSync(accountFile, JSON.stringify(settings));
    configureInternalSending(new AccountManager(configDir),["sender","receiver","copy"]);

    const subject = "MailAster loopback reply acceptance";
    const client = await fixture.archiveClient();
    let parentId: string;
    try {
      const pending = await client.callTool({ name: "send_email", arguments: {
        account: "receiver", to: ["sender@example.com"], subject,
        body: "Synthetic acceptance, please reply.\r\n", confirm_new_recipient: true,
      } });
      expect(pending.isError).not.toBe(true);
      const text = (pending.content as {text: string}[])[0].text;
      expect(text).not.toContain("fixture_review");
      const id = /Pending id: ([a-f0-9]{8})/.exec(text);
      expect(id).toBeTruthy();
      parentId = id![1];
      const sent = await client.callTool({ name: "fixture_review", arguments: { account: "receiver", pending_id: parentId } });
      expect(sent.isError).not.toBe(true);
    } finally { await client.close(); }

    const receipt = (id: string) => JSON.parse(readFileSync(join(configDir, "submissions", id, "status.json"), "utf8"));
    const raw = (id: string) => readFileSync(join(configDir, "submissions", id, "wire.eml"));
    const parent = receipt(parentId);
    expect(parent).toMatchObject({ status: "accepted", accepted: ["sender@example.com"], rejected: [] });
    expect(createHash("sha256").update(raw(parentId)).digest("hex")).toBe(parent.wireSha256);
    expect((await fixture.control({})).deliveries).toHaveLength(1);

    const calls: string[] = [];
    const bodies: string[] = [];
    let interruptInitialRead = true;
    let omittedParentHeaders = 0;
    let encodedParentHeaders = 0;
    let editedRoot: unknown;
    const connect = async () => {
      const session = await fixture.archiveClient();
      const call = session.callTool.bind(session);
      vi.spyOn(session, "callTool").mockImplementation(async (...args) => {
        calls.push(args[0].name);
        if (["reply_email", "update_draft"].includes(args[0].name)) {
          bodies.push(String(args[0].arguments?.body));
        }
        if (args[0].name === "update_draft") editedRoot = args[0].arguments?.draft_id;
        const result = await call(...args);
        if (args[0].name === "read_email" && args[0].arguments?.account === "sender") {
          const id = String(args[0].arguments.message_id);
          const folder = decodeImapId(id, settings.accounts.sender.accountId, false).folder;
          if (folder === "草稿箱") {
            if (interruptInitialRead) {
              interruptInitialRead = false;
              throw new Error("First draft read interrupted");
            }
            for (const item of result.content as {type: string; text: string}[]) {
              if (item.type !== "text") continue;
              const before = item.text;
              const field = /^\*\*In-Reply-To:\*\* \[(UNTRUSTED_IN_REPLY_TO_[a-f\d]{8})\]\n([^\n]+)\n\[\/\1\]\n/m;
              if (editedRoot) {
                item.text = before.replace(field, (full, _fence, parentId: string) =>
                  full.replace(parentId, "=?UTF-8?B?" + Buffer.from(parentId).toString("base64") + "?="));
                encodedParentHeaders++;
              } else {
                item.text = before.replace(field, "");
                omittedParentHeaders++;
              }
              expect(item.text).not.toBe(before);
              expect(item.text).toContain("**References:**");
            }
          }
        }
        return result;
      });
      return session;
    };
    const journalPath = join(fixture.directory, "reply-proof.json");
    const options = { connect, configDir, sender: "sender", peer: "receiver", marker: "LOOPBACK-EDIT", parentId, journalPath, waitMs: 2000 };
    const writes = () => calls.filter(name => ["reply_email", "update_draft", "send_draft", "fixture_review", "send_email", "create_draft"].includes(name));
    const interrupted = await verifyEditedReply(options);
    expect(interrupted).toMatchObject({ passed: false, stage: "read-initial-draft" });
    expect(writes()).toEqual(["reply_email"]);
    expect((await fixture.control({})).deliveries).toHaveLength(1);
    const savedRoot = JSON.parse(readFileSync(journalPath, "utf8"));
    expect(savedRoot).toMatchObject({ step: "creating", first: expect.stringMatching(/^draft-/) });
    expect(savedRoot.id).toBeUndefined();
    const first = await verifyEditedReply(options);
    expect(first, JSON.stringify(first)).toMatchObject({ passed: true, received: true, reused: true });
    expect(first.pendingId).toMatch(/^[a-f0-9]{8}$/);
    expect(editedRoot).toBe(savedRoot.first);
    expect(omittedParentHeaders).toBeGreaterThanOrEqual(2);
    expect(encodedParentHeaders).toBeGreaterThanOrEqual(1);
    expect(writes()).toEqual(["reply_email", "update_draft", "send_draft", "fixture_review"]);
    expect(statSync(journalPath).mode & 0o777).toBe(0o600);

    const submitted = receipt(first.pendingId);
    expect(submitted).toMatchObject({ status: "accepted", accepted: ["receiver@example.com"], rejected: [],
      accountId: settings.accounts.sender.accountId, cleanup: "done" });
    expect(submitted.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const submittedWire = raw(first.pendingId);
    expect(createHash("sha256").update(submittedWire).digest("hex")).toBe(submitted.wireSha256);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toBe(bodies[1]);
    const finalBody = execFileSync("python3", ["-c", [
      "import sys, email.policy",
      "from email.parser import BytesParser",
      "message = BytesParser(policy=email.policy.default).parsebytes(sys.stdin.buffer.read())",
      "sys.stdout.write(message.get_body(preferencelist=('plain',)).get_content())",
    ].join("\n")], { input: submittedWire, encoding: "utf8" });
    expect(finalBody).toContain(bodies[1].trimEnd());
    expect(finalBody).toContain("Original ------------------");
    expect(finalBody).toContain("\nSynthetic acceptance, please reply.");
    expect(finalBody).not.toContain("> Synthetic");
    const html = execFileSync("python3", ["-c", [
      "import sys, email.policy",
      "from email.parser import BytesParser",
      "message = BytesParser(policy=email.policy.default).parsebytes(sys.stdin.buffer.read())",
      "sys.stdout.write(message.get_body(preferencelist=('html',)).get_content())",
    ].join("\n")], { input: submittedWire, encoding: "utf8" });
    expect(html).toContain(bodies[1].trimEnd());
    expect(html).toContain("background:#efefef;padding:8px;");
    expect(html).toContain("<div>Synthetic acceptance, please reply.</div>");
    expect(html.match(/<includetail>/g)).toHaveLength(1);
    const delivered = await fixture.control({});
    expect(delivered.deliveries).toEqual([["sender@example.com"], ["receiver@example.com"]]);
    expect(delivered.received).toHaveLength(1);
    expect(delivered.received[0]).toMatchObject({ to: "receiver@example.com", subject: "Re: " + subject, cc: null, bcc: [], reply: parent.messageId });
    expect(delivered.received[0].references).toContain(parent.messageId);

    calls.length = 0;
    const again = await verifyEditedReply(options);
    expect(again, JSON.stringify(again)).toMatchObject({ passed: true, received: true, pendingId: first.pendingId, reused: true });
    expect(writes()).toEqual([]);
    expect((await fixture.control({})).deliveries).toEqual(delivered.deliveries);
  } finally { await fixture.close(); }
}, 60_000);
