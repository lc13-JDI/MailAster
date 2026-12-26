import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ImapFlow } from "imapflow";
import { ImapProvider } from "../../src/providers/imap.js";
import { decodeImapId, encodeImapId } from "../../src/providers/imap-id.js";
import { prepareDelivery } from "../../src/providers/delivery.js";
import { startMailboxFixture, clientFixture } from "./fixture-environment.mjs";

const run = promisify(execFile);
const env: Record<string, string> = {};
let directory: string;
let fixture: Awaited<ReturnType<typeof startMailboxFixture>>;
let client: Client;

async function control(request: object): Promise<any> {
  return fixture.control(request);
}

async function reconnect() {
  await client.close();
  client = await fixture.client();
}

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
  const text = (result.content as { text: string }[]).map(item => item.text).join("\n");
  expect(result.isError, text).not.toBe(true);
  return text;
}

async function cli(command: string, id: string) {
  try {
    const { stdout } = await run(process.execPath, [clientFixture, command, id], { env, timeout: 15_000 });
    return { code: 0, stdout };
  } catch (err: any) {
    if (typeof err.code !== "number") throw err;
    return { code: err.code, stdout: err.stdout as string };
  }
}

async function queue(subject: string, to = ["receiver@example.com"]) {
  const text = await call("send_email", {
    account: "sender", to, subject, delivery:"shared", body: "Protocol payload", confirm_new_recipient: true,
  });
  return pendingId(text);
}

function pendingId(text: string) {
  const match = /Pending id:\s*([\w-]+)/i.exec(text);
  expect(match, text).toBeTruthy();
  return match![1];
}

function draftId(text: string) {
  const match = /Draft ID:\s*(\S+)/i.exec(text);
  expect(match, text).toBeTruthy();
  return match![1];
}

async function readInbox(subject: string) {
  const found = await call("search_emails", { account: "receiver", folder: "INBOX", query: subject });
  const id = /\*\*([^*]+)\*\*/.exec(found)?.[1];
  expect(id, found).toBeTruthy();
  return { id: id!, text: await call("read_email", { account: "receiver", message_id: id }) };
}

async function setFaults(...enabled: string[]) {
  await control({ faults: enabled });
}

async function count() {
  return (await control({})).deliveries.length as number;
}

beforeAll(async () => {
  fixture = await startMailboxFixture();
  directory = fixture.directory;
  Object.assign(env, fixture.env);
  client = await fixture.client();
}, 20_000);

afterAll(async () => {
  try { await client?.close(); }
  finally { await fixture?.close(); }
});

describe("MailAster over stdio, IMAPS and authenticated STARTTLS SMTP", () => {
  it("reads the stored recipient fields when IMAP projects the owner into an empty draft To", async () => {
    const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
    const email = "sender@example.com";
    const imap = new ImapFlow({ host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
      auth: { user: email, pass: "synthetic-fixture-only" }, logger: false });
    await imap.connect();
    try {
      const provider = new ImapProvider(imap, {} as any, email, "sender");
      const id = await provider.createDraft([], "empty recipient projection", "fixture");
      await setFaults("project-empty-to-as-owner");
      const before = await count();
      const raw = await provider.readDraftSource(id);
      expect(raw.toString()).toMatch(/^To: *\r$/m);
      const uid = decodeImapId(id, "sender", false).uid;
      const projected = await imap.fetchOne(uid, {envelope:true}, {uid:true});
      expect(projected && projected.envelope?.to?.[0]?.address).toBe(email);
      expect((await provider.readMessage(id)).to).toEqual([]);
      expect((await provider.readMessage(id.replace(/^draft-/, "imap-"))).to).toEqual([]);
      expect((await provider.listDrafts()).find(row => row.id === id)?.to).toEqual([]);
      expect(await provider.getDraftRecipients(id)).toEqual([]);
      await expect(provider.sendDraft(id)).rejects.toThrow(/recipient/i);
      expect(await count()).toBe(before);
    } finally { await setFaults(); await imap.logout(); }
  });
  it("confirms Sent copies by exact header PEEK when Message-ID search omits the archived copy and reports false hits", async () => {
    const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
    const email = "copy@example.com";
    const imap = new ImapFlow({ host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
      auth: { user: email, pass: "synthetic-fixture-only" }, logger: false, emitLogs: true });
    await imap.connect();
    try {
      const provider = new ImapProvider(imap, {} as any, email, "copy");
      const message = () => prepareDelivery(Buffer.from(`From: ${email}\r\nSubject: archived copy\r\n\r\nfixture body`), email, ["sender@example.com"]);
      const archived = message(), unrelated = message(), missing = message();
      await imap.mailboxOpen("Sent");
      await imap.append("Sent", archived.raw, []);
      await imap.append("Sent", unrelated.raw, []);
      const flags = async () => (await imap.fetchAll("1:*", { uid: true, flags: true })).map(msg => [msg.uid, msg.flags?.has("\\Seen")]);
      const before = await flags();
      expect(before).toHaveLength(2);
      expect(before.every(([, seen]) => !seen)).toBe(true);
      let flagEvents = 0;
      const onFlags = () => { flagEvents++; };
      imap.on("flags", onFlags);
      const requested = { uid: true, flags: true, headers: ["message-id"] };
      const combined = await imap.fetchAll("1:2", requested);
      expect(combined).toHaveLength(2);
      expect(combined.every(row => row.flags && row.headers)).toBe(true);
      await setFaults("split-fetch-flags", "notify-flags", "broken-sent-search");
      const split = await imap.fetchAll("1:2", requested);
      expect(split).toHaveLength(4);
      expect(split.filter(row => row.flags && !row.headers && !row.uid)).toHaveLength(2);
      expect(split.filter(row => row.headers && row.uid && !row.flags)).toHaveLength(2);
      const firstFragment = await imap.fetchOne(1, requested);
      expect(firstFragment && firstFragment.flags).toBeInstanceOf(Set);
      expect(firstFragment && firstFragment.headers).toBeUndefined();
      expect(flagEvents).toBe(0);
      await imap.noop();
      expect(flagEvents).toBe(1);
      imap.off("flags", onFlags);
      await setFaults("split-fetch-flags", "broken-sent-search", "omit-sent-uidnext");
      expect(await imap.search({ header: { "Message-ID": archived.messageId } }, { uid: true })).toEqual([before[1][0]]);
      expect(await imap.search({ header: { "Message-ID": missing.messageId } }, { uid: true })).toEqual(before.map(([uid]) => uid));
      await imap.mailboxOpen("INBOX", { readOnly: true });
      let examined = false, fullRead = false, headerPeeks = 0, sawWrite = false;
      const watch = (event: { src?: string; msg?: string }) => {
        if (event.src !== "c" || !event.msg) return;
        examined ||= /\bEXAMINE\b/.test(event.msg);
        sawWrite ||= /\b(?:SELECT|APPEND|STORE|EXPUNGE|MOVE|COPY)\b/i.test(event.msg);
        if (!/\bFETCH\b/i.test(event.msg)) return;
        if (/BODY\.PEEK\[HEADER\]/i.test(event.msg)) headerPeeks++;
        fullRead ||= /\b(?:ENVELOPE|RFC822\.TEXT|BODYSTRUCTURE)\b|BODY(?:\.PEEK)?\[(?!HEADER\])/i.test(event.msg);
      };
      const initialNext: Array<number | undefined> = [];
      const onOpen = (box: { path: string; uidNext?: number }) => { if (box.path === "Sent") initialNext.push(box.uidNext); };
      imap.on("mailboxOpen", onOpen);
      imap.on("log", watch);
      expect(await provider.archiveDelivery(archived, "server")).toBe(true);
      expect(initialNext).toEqual([undefined]);
      expect(imap.mailbox && imap.mailbox.uidNext).toBe(Number(before[1][0]) + 1);
      expect(await provider.archiveDelivery(missing, "server")).toBe(false);
      imap.off("log", watch);
      expect(examined).toBe(true);
      expect(headerPeeks).toBeGreaterThan(0);
      expect(fullRead).toBe(false);
      expect(sawWrite).toBe(false);
      await imap.mailboxOpen("INBOX", { readOnly: true });
      expect(await provider.archiveDelivery(archived, "append")).toBe(true);
      expect(initialNext).toEqual([undefined, undefined]);
      imap.off("mailboxOpen", onOpen);
      expect(await flags()).toEqual(before);
    } finally { await setFaults(); await imap.logout(); }
  }, 30_000);

  it.each([
    ["omit-sent-id-fields", false], ["omit-sent-id-fields", true],
    ["truncate-sent-id-fields", false], ["truncate-sent-id-fields", true],
    ["untagged-sent-mode", false], ["wrong-sent-mode", false],
  ] as const)("checks full stored Sent headers under EXAMINE with %s, rewritten ID %s", async (fault, rewritten) => {
      const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
      const email = "blind@example.com";
      const imap = new ImapFlow({ host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
        auth: { user: email, pass: "synthetic-fixture-only" }, logger: false, emitLogs: true });
      await imap.connect();
      try {
        const provider = new ImapProvider(imap, {} as any, email);
        const from = rewritten ? "mailaster-protocol-fixture@qq.com" : email;
        const delivery = prepareDelivery(Buffer.from("Subject: stored Sent header\r\n\r\nfixture"), from, ["copy@example.com"], rewritten ? "qq" : undefined);
        // Start with a writable selection. Confirmation must explicitly EXAMINE Sent.
        await imap.mailboxOpen("Sent");
        const stored = rewritten ? Buffer.from(delivery.raw.toString().replace(delivery.messageId, "<rewritten@example.com>")) : delivery.raw;
        const result = await imap.append("Sent", stored, []);
        if (!result || !result.uid) throw new Error("Fixture APPENDUID missing.");
        const uid = result.uid;
        await setFaults(fault);
        const observed: string[] = [];
        const record = (event: { src?: string; msg?: string }) => { if (event.src === "c" && event.msg) observed.push(event.msg); };
        imap.on("log", record);
        const check = provider.archiveDelivery(delivery, "server");
        if (fault === "wrong-sent-mode") await expect(check).rejects.toThrow();
        else await expect(check).resolves.toBe(true);
        imap.off("log", record);
        expect(observed.some(s => /\bEXAMINE\b/.test(s))).toBe(true);
        expect(observed.some(s => /\b(?:APPEND|SELECT|STORE|EXPUNGE)\b/.test(s))).toBe(false);
        const fetched = observed.filter(s => /\bFETCH\b/.test(s));
        if (fault === "wrong-sent-mode") expect(fetched).toHaveLength(0);
        else {
          expect(fetched).toHaveLength(1); // one search hit, or one page for the unique QQ marker
          expect(fetched[0]).toMatch(/BODY\.PEEK\[HEADER\]/i);
        }
        const copy = await imap.fetchOne(uid, { uid: true, flags: true }, { uid: true });
        expect(copy && copy.flags?.has("\\Seen")).toBe(false);
      } finally { await setFaults(); await imap.logout(); }
    }, 30_000);

  it("examines two synthetic draft versions with UID BODY.PEEK and preserves their unread flags", async () => {
    const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
    const email = "sender@example.com";
    const imap = new ImapFlow({ host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
      auth: { user: email, pass: "synthetic-fixture-only" }, logger: false, emitLogs: true });
    await imap.connect();
    try {
      const p = new ImapProvider(imap, {} as any, email, "sender");
      const subject = "private structural diagnostic fixture";
      const first = await p.createDraft([], subject, "first");
      await setFaults("cleanup");
      try {
        await expect(p.updateDraft(first, [], subject, "second", {
          attachments: [{ filename: "private.bin", data: Buffer.from("fixture bytes"), mimeType: "application/octet-stream" }],
        })).rejects.toThrow();
      } finally { await setFaults(); }
      const matching = (await p.listDrafts()).filter(d => d.subject === subject);
      expect(matching).toHaveLength(2);
      const second = matching.find(d => d.id !== first)!.id;
      const uids = [first, second].map(id => decodeImapId(id, "sender", false).uid);
      const flagged = async () => (await imap.fetchAll(uids, { uid: true, flags: true }, { uid: true })).map(msg => msg.flags?.has("\\Seen"));
      expect(await flagged()).toEqual([false, false]);
      const before = await count();
      let examined = false, sawWrite = false, bodyReads = 0;
      const readUids = new Set<number>();
      const watch = (event: { src?: string; msg?: string }) => {
        if (event.src !== "c" || !event.msg) return;
        examined ||= /\bEXAMINE\b/.test(event.msg);
        sawWrite ||= /\b(?:SELECT|APPEND|STORE|EXPUNGE|MOVE|COPY)\b/.test(event.msg);
        if (event.msg.includes("BODY.PEEK[")) {
          bodyReads++;
          readUids.add(Number(/\bUID FETCH (\d+)\b/.exec(event.msg)?.[1]));
        }
      };
      imap.on("log", watch);
      await setFaults("broken-draft-search", "split-fetch-flags");
      let report;
      try {
        report = await p.checkDraftPair(first, second);
        imap.off("log", watch);
        await expect(p.readDraftSource(first)).rejects.toThrow(/conflicting/);
        const clean = await p.createDraft([], "separate family", "first");
        const updated = await p.updateDraft(clean, [], "separate family", "second");
        expect((await p.readDraftSource(updated)).toString()).toContain("second");
      } finally { await setFaults(); }
      expect(report).toMatchObject({ sameRoot: true, older: { stable: true }, newer: { stable: true, attachmentPartTwo: { status: "sampled" } },
        versionSearch: { older: true, newer: false, others: false }, headerSearch: { older: true, newer: true } });
      expect(JSON.stringify(report)).not.toMatch(/private|fixture bytes|example\.com/);
      expect(examined).toBe(true);
      expect(sawWrite).toBe(false);
      expect(bodyReads).toBeGreaterThanOrEqual(4);
      expect(readUids).toEqual(new Set(uids));
      expect(await flagged()).toEqual([false, false]);
      expect(await count()).toBe(before);
    } finally { await imap.logout(); }
  }, 30_000);

  it.each([
    ["personal QQ", { domain: "qq.com", login: "copy@example.com", fault: "qq-personal-draft",
      prefix: /^X-QQ-MID: synthetic-storage-id\r\nMessage-ID: / }],
    ["163", { domain: "163.com", login: "coordinator@example.com", fault: "163-draft",
      prefix: /^Received: [\x20-\x7e]+\r\n\t[\x20-\x7e]+\r\nMessage-ID: / }],
  ] as const)("reopens a %s draft with its single storage header and one closing CRLF", async (_label, { domain, login, fault, prefix }) => {
    const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
    const options = { host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
      auth: { user: login, pass: "synthetic-fixture-only" }, logger: false as const };
    // Only this synthetic identity selects the domain's draft storage rules.
    const provider = (connection: ImapFlow) => new ImapProvider(connection, {} as any, "mailaster-protocol-fixture@" + domain, fault);
    let connection = new ImapFlow(options);
    await connection.connect();
    const before = await count();
    try {
      await setFaults(fault);
      const initial = provider(connection);
      const subject = domain + " single-header draft";
      const attachment = (data: string) => ({ data: Buffer.from(data), filename: "测试凭证.txt", mimeType: "text/plain" });
      const first = await initial.createDraft(["receiver@example.com"], subject, "初版", { attachments: [attachment("第一版附件")] });
      expect((await initial.readMessage(first)).body).toContain("初版");
      const finalFile = attachment("新版附件逐字节核对\n");
      const latest = await initial.updateDraft(first, ["receiver@example.com"], subject, "终版", { attachments: [finalFile] });
      expect(latest).not.toBe(first);
      await connection.logout();
      connection = new ImapFlow(options);
      await connection.connect();

      const reopened = provider(connection);
      const draft = await reopened.readMessage(latest);
      expect(draft).toMatchObject({ subject, to: ["receiver@example.com"], body: expect.stringContaining("终版") });
      expect(draft.attachments).toMatchObject([{ id: "2", filename: finalFile.filename }]);
      expect((await reopened.downloadAttachment(latest, "2")).data.equals(finalFile.data)).toBe(true);
      const source = (await reopened.readDraftSource(latest)).toString("latin1");
      expect(source).toMatch(prefix);
      const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(source)?.[1];
      expect(boundary).toBeTruthy();
      expect(source.endsWith("\r\n--" + boundary + "--\r\n")).toBe(true);
      expect((await reopened.listDrafts()).filter(item => item.subject === subject).map(item => item.id)).toEqual([latest]);
      const oldUid = decodeImapId(first, fault, false).uid;
      expect(await connection.fetchOne(oldUid, { uid: true }, { uid: true })).toBe(false);
      expect(await count()).toBe(before);
    } finally { await setFaults(); await connection.logout(); }
  }, 30_000);

  it.each(["delayed-draft-exists", "omit-projected-draft-root", "inject-draft-sibling"])(
    "checks the stored draft headers and fresh mailbox membership with %s", async fault => {
      const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
      const imap = new ImapFlow({ host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
        auth: { user: "blind@example.com", pass: "synthetic-fixture-only" }, logger: false });
      await imap.connect();
      try {
        const p = new ImapProvider(imap, {} as any, "blind@example.com", "scan-fixture");
        const subject = "Draft version scan " + fault;
        const original = await p.createDraft([], subject, "first");
        const fork = fault === "inject-draft-sibling";
        await setFaults(...(fork ? [fault, "omit-projected-draft-root", "delayed-draft-exists"] : [fault]));
        const update = p.updateDraft(original, [], subject, "revision");
        if (fork) {
          await expect(update).rejects.toThrow(/extra active version/);
          expect((await p.listDrafts()).filter(d => d.subject === subject)).toHaveLength(3);
          expect((await p.readMessage(original)).body).toContain("first");
        } else {
          const next = await update;
          expect((await p.readDraftSource(next)).toString()).toContain("revision");
          expect((await p.listDrafts()).filter(d => d.subject === subject).map(d => d.id)).toEqual([next]);
        }
      } finally { await setFaults(); await imap.logout(); }
    }, 30_000);

  it("preserves the exact Fudan reply body when the store appends two extra CRLF to an attachment-free draft", async () => {
    const { imap: port } = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
    const options = { host: "127.0.0.1", port, secure: true, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS) },
      auth: { user: "blind@example.com", pass: "synthetic-fixture-only" }, logger: false as const };
    const owner = "fudan-draft-fixture";
    const provider = (imap: ImapFlow) => new ImapProvider(imap, {} as any, "mailaster-protocol-fixture@m.fudan.edu.cn", owner, [], "fudan");
    const subject = "Re: fixture body";
    const to = ["receiver@example.com"];
    const initialBody = "这是本轮初稿。";
    const finalBody = "这是已核对的终稿。\r\n";
    const before = await count();
    let connection = new ImapFlow(options);
    await connection.connect();
    try {
      const parent = await connection.append("INBOX", Buffer.from([
        "From: receiver@example.com", "To: blind@example.com", "Subject: fixture body",
        "Message-ID: <parent@example.com>", "References: <ancestor@example.com>", "", "original",
      ].join("\r\n")), []);
      if (!parent || !parent.uid || !parent.uidValidity) throw Error("Missing fixture parent APPENDUID");
      const parentId = encodeImapId(owner, "INBOX", String(parent.uidValidity), parent.uid, false);
      await setFaults("fudan-draft-crlfs");
      const first = await provider(connection).createDraft(to, subject, initialBody, { inReplyTo: parentId });
      expect((await provider(connection).readMessage(first)).body).toBe(initialBody);
      const latest = await provider(connection).updateDraft(first, to, subject, finalBody);
      await connection.logout();
      connection = new ImapFlow(options);
      await connection.connect();
      const reopened = provider(connection);
      const draft = await reopened.readMessage(latest);
      expect(draft).toMatchObject({ subject, to, body: finalBody, inReplyTo: "<parent@example.com>",
        references: "<ancestor@example.com> <parent@example.com>" });
      expect(draft.attachments ?? []).toHaveLength(0);
      const stored = (await reopened.readDraftSource(latest)).toString("utf8");
      const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(stored)?.[1];
      expect(boundary).toBeTruthy();
      expect(stored.split("\r\n--" + boundary + "\r\n")).toHaveLength(2);
      expect(stored.endsWith("\r\n\r\n" + finalBody + "\r\n--" + boundary + "--\r\n\r\n\r\n")).toBe(true);
      expect((await reopened.listDrafts()).filter(item => item.subject === subject).map(item => item.id)).toEqual([latest]);
      expect(await connection.fetchOne(decodeImapId(first, owner, false).uid, { uid: true }, { uid: true })).toBe(false);
      expect(await count()).toBe(before);
    } finally { await setFaults(); await connection.logout(); }
  }, 30_000);

  it("reopens an edited server draft, confirms its final body, delivers once and reads the MIME part from the recipient", async () => {
    const start = await count();
    const original = join(directory, "v1.txt");
    const replacement = join(directory, "票据.txt");
    writeFileSync(original, "original bytes");
    const bytes = Buffer.from("new attachment bytes\n", "utf8");
    writeFileSync(replacement, bytes);
    const subject = "A4 draft roundtrip";
    const to = ["receiver@example.com"];
    const bcc = ["copy@example.com"];
    const first = draftId(await call("create_draft", {
      account: "sender", subject, to, bcc, body: "original body", attachments: [original],
    }));
    const originalMail = await call("read_email", { account: "sender", message_id: first });
    expect(originalMail).toContain("original body");
    expect(originalMail).toContain("v1.txt");
    const final = draftId(await call("update_draft", {
      account: "sender", draft_id: first, subject, to, bcc, body: "final body", attachments: [replacement],
    }));
    expect(final).not.toBe(first);
    await reconnect();
    const listing = await call("list_drafts", { account: "sender" });
    expect(listing).toContain(final);
    expect(listing).not.toContain(first);
    const updated = await call("read_email", { account: "sender", message_id: final });
    expect(updated).toContain("final body");
    expect(updated).toContain("票据.txt");
    expect(updated).not.toContain("v1.txt");
    const id = pendingId(await call("send_draft", { account: "sender", draft_id: final, confirm_new_recipient: true }));
    expect(await count()).toBe(start);
    const results = await Promise.all([cli("approve", id), cli("approve", id)]);
    const success = results.find(result => result.code === 0);
    expect(success, JSON.stringify(results)).toBeTruthy();
    expect(success!.stdout).toContain("final body");
    expect(success!.stdout).toContain("copy@example.com");
    expect(success!.stdout).toContain("票据.txt");
    expect(await count()).toBe(start + 1);
    expect((await control({})).deliveries.at(-1).sort()).toEqual(["copy@example.com", ...to]);
    const received = await readInbox(subject);
    expect(received.text).toContain("final body");
    expect(received.text).toContain("票据.txt");
    const receipt = (await control({})).received.find((mail: any) => mail.subject === subject);
    expect(receipt.bcc).toEqual([]);
    expect(receipt.unread).toBe(true);
    const destination = join(directory, "invoices");
    const saved = JSON.parse(await call("download_attachment", {
      account: "receiver", message_id: received.id, attachment_id: "2", save_to: destination,
    }));
    expect(saved.status).toBe("downloaded");
    expect(readFileSync(saved.path)).toEqual(bytes);
    expect(await call("list_drafts", { account: "sender" })).not.toContain(final);
  }, 45_000);

  it("checks both logins independently without DATA and reports untrusted certificates", async () => {
    const start = await count();
    async function probe(mode: string, trust: boolean) {
      const childEnv = { ...env };
      if (!trust) delete childEnv.NODE_EXTRA_CA_CERTS;
      const { stdout } = await run(process.execPath, [clientFixture, mode], { env: childEnv, timeout: 15_000 });
      return JSON.parse(stdout);
    }
    const ok = await probe("probe", true);
    expect(ok).toMatchObject({ imap: "ok", smtp: "ok" });
    expect(ok.folders).toEqual(expect.arrayContaining(["\\Drafts", "\\Sent"]));
    try {
      await setFaults("unmarked-folders");
      const localized = await probe("probe", true);
      expect(localized).toMatchObject({ imap: "ok", smtp: "ok", folderStatus: "ok" });
      expect(localized.folders).toEqual(expect.arrayContaining(["\\Drafts", "\\Sent"]));
      expect(localized.capabilities).not.toContain("SPECIAL-USE");
      // Both role folders for this account can be selected even when empty.
      expect(await call("list_drafts", { account: "receiver" })).toMatch(/no drafts/i);
      await setFaults("unmarked-folders", "unselectable-sent");
      const incomplete = await probe("probe", true);
      expect(incomplete).toMatchObject({ imap: "ok", smtp: "ok" });
      expect(incomplete.folderStatus).toMatch(/Sent/);
      expect(incomplete.folders).toContain("\\Drafts");
      expect(incomplete.folders).not.toContain("\\Sent");
    } finally { await setFaults(); }
    const badLogin = await probe("probe-wrong-password", true);
    expect(badLogin).toMatchObject({ imap: "authentication rejected", smtp: "authentication rejected" });
    const badCert = await probe("probe", false);
    expect(badCert).toMatchObject({ imap: "TLS certificate check failed", smtp: "TLS certificate check failed" });
    expect(await count()).toBe(start);
  }, 30_000);

  it("applies Reply-To, excludes own aliases, preserves the thread and keeps Bcc out of visible headers", async () => {
    await control({ seed: "thread_multi_reply" });
    const subject = "隔离回复验收";
    const original = await call("search_emails", { account: "sender", folder: "INBOX", subject });
    const id = /\*\*(imap-[\w-]+)\*\*/.exec(original)?.[1];
    expect(id, original).toBeTruthy();
    const start = await count();
    const reply = pendingId(await call("reply_email", {
      account: "sender", message_id: id, reply_all: true, bcc: ["blind@example.com"],
      body: "合成回复正文", confirm_new_recipient: true,
    }));
    const result = await cli("approve", reply);
    expect(result.code, result.stdout).toBe(0);
    const report = await control({});
    expect(report.deliveries.length).toBe(start + 1);
    expect(report.deliveries.at(-1).sort()).toEqual(["blind@example.com", "coordinator@example.com", "copy@example.com", "receiver@example.com"]);
    const receipt = report.received.find((mail: any) => mail.subject === "Re: " + subject);
    expect(receipt).toMatchObject({
      bcc: [], cc: "copy@example.com", to: '"Zhou, Lin" <receiver@example.com>, coordinator@example.com', reply: "<original@example.com>",
      references: "<ancestor@example.com> <original@example.com>",
    });
    expect((await readInbox("Re: " + subject)).text).toContain("合成回复正文");
  }, 30_000);

  it("refuses a queued version after a second IMAP session replaces it", async () => {
    const to = ["receiver@example.com"];
    const subject = "A4 stale approval";
    const start = await count();
    const original = draftId(await call("create_draft", { account: "sender", to, subject, body: "old version" }));
    const id = pendingId(await call("send_draft", { account: "sender", draft_id: original, confirm_new_recipient: true }));
    await reconnect();
    const replacement = draftId(await call("update_draft", {
      account: "sender", draft_id: original, to, subject, body: "new version",
    }));
    const result = await cli("approve", id);
    expect(result.code).not.toBe(0);
    expect(await count()).toBe(start);
    expect(await call("read_email", { account: "sender", message_id: replacement })).toContain("new version");
  });

  it("detects divergent edits when two stdio clients append replacements before either can remove the original", async () => {
    const to = ["receiver@example.com"];
    const subject = "A4 conflicting revisions";
    const original = draftId(await call("create_draft", { account: "sender", to, subject, body: "old version" }));
    const peer = await fixture.client();
    const start = await count();
    const args = { account: "sender", draft_id: original, to, subject };
    await setFaults("race-append");
    try {
      const attempts = await Promise.all([client, peer].map((session, index) =>
        session.callTool({ name: "update_draft", arguments: { ...args, body: "revision " + index } })));
      expect(attempts.map(result => result.isError)).toEqual([true, true]);
    } finally {
      await setFaults();
      await peer.close();
    }
    await reconnect();
    const listing = await call("list_drafts", { account: "sender" });
    let rejected = 0;
    for (const match of listing.matchAll(/\*\*(draft-[\w-]+)\*\*/g)) {
      const message = await call("read_email", { account: "sender", message_id: match[1] });
      if (!message.includes(subject)) continue;
      const send = await client.callTool({ name: "send_draft", arguments: {
        account: "sender", draft_id: match[1], confirm_new_recipient: true,
      } });
      expect(send.isError).toBe(true);
      rejected++;
    }
    expect(rejected).toBe(3);
    expect(await count()).toBe(start);
  }, 30_000);

  it("recovers an APPEND without APPENDUID by its unique Message-ID", async () => {
    await setFaults("no-appenduid");
    try {
      const id = draftId(await call("create_draft", {
        account: "sender", subject: "A4 no appenduid", to: ["receiver@example.com"], body: "fallback draft",
      }));
      expect(await call("read_email", { account: "sender", message_id: id })).toContain("fallback draft");
    } finally {
      await setFaults();
    }
  });

  it("cancels without SMTP and keeps the wire delivery count at zero for all rejected recipients", async () => {
    const start = await count();
    const cancelled = await queue("A4 cancel");
    expect((await cli("cancel", cancelled)).code).not.toBe(0);
    expect(await count()).toBe(start);
    const denied = await queue("A4 rejected", ["absent@example.com"]);
    const result = await cli("approve", denied);
    expect(result.stdout).toMatch(/reject|refus/i);
    expect(await count()).toBe(start);
  }, 30_000);

  it("reports partial acceptance and delivers only to accepted envelope recipients", async () => {
    const start = await count();
    const subject = "A4 partial";
    const id = await queue(subject, ["receiver@example.com", "absent@example.com"]);
    const result = await cli("approve", id);
    expect(result.stdout).toMatch(/partial/i);
    expect(result.stdout).toContain("absent@example.com");
    expect((await control({})).deliveries.at(-1)).toEqual(["receiver@example.com"]);
    expect((await readInbox(subject)).text).toContain("Protocol payload");
    await cli("approve", id);
    expect(await count()).toBe(start + 1);
  }, 30_000);

  it("keeps the reply unknown after the receiving server stores DATA then disconnects", async () => {
    const start = await count();
    const subject = "A4 uncertain receipt";
    const id = await queue(subject);
    await setFaults("lost-reply");
    try {
      const result = await cli("approve", id);
      expect(result.stdout).toMatch(/unknown/i);
    } finally {
      await setFaults();
    }
    expect((await readInbox(subject)).text).toContain("Protocol payload");
    await cli("approve", id);
    expect(await count()).toBe(start + 1);
  }, 30_000);

  it("repairs a failed sent copy and draft cleanup after SMTP acceptance without a second DATA", async () => {
    const start = await count();
    const subject = "A4 failed postprocessing";
    const draft = draftId(await call("create_draft", {
      account: "sender", subject, to: ["receiver@example.com"], body: "postprocessing probe",
    }));
    const id = pendingId(await call("send_draft", { account: "sender", draft_id: draft, confirm_new_recipient: true }));
    await setFaults("archive", "cleanup");
    try {
      const result = await cli("approve", id);
      expect(result.stdout).toMatch(/accepted/i);
      expect(result.stdout).toMatch(/failed|pending/i);
    } finally {
      await setFaults();
    }
    expect((await readInbox(subject)).text).toContain("postprocessing probe");
    const repair = await cli("repair", id);
    expect(repair.code, repair.stdout).toBe(0);
    expect(await call("search_emails", { account: "sender", folder: "Sent", query: subject })).toContain(subject);
    expect(await call("list_drafts", { account: "sender" })).not.toContain(draft);
    expect(await count()).toBe(start + 1);
  }, 30_000);
  it("organizes a synthetic month with two same-name documents, a repeat download and a link-only message", async () => {
    await control({ seed: "invoices" });
    await reconnect();
    const filter = {
      account: "receiver", folder: "INBOX", subject: "隔离发票", sender: "billing@example.com",
      since: "2026-11-01T00:00:00+08:00", before: "2026-12-01T00:00:00+08:00", max_results: 2,
    };
    const ids = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await call("search_emails", { ...filter, cursor });
      expect(result).toMatch(/Scanned:/i);
      for (const match of result.matchAll(/\*\*(imap-[\w-]+)\*\*/g)) ids.add(match[1]);
      const next = /Next cursor:\s*(\S+)/i.exec(result)?.[1];
      expect(next, result).toBeTruthy();
      if (next === "none") break;
      expect(next).not.toBe(cursor);
      cursor = next;
    }
    expect(ids.size).toBe(3);
    const october = await call("search_emails", {
      ...filter, since: "2026-10-01T00:00:00+08:00", before: "2026-11-01T00:00:00+08:00",
    });
    expect(october.match(/\*\*imap-[\w-]+\*\*/g)).toHaveLength(1);
    const paths = [];
    let links = 0;
    const month = join(directory, "invoices", "2026-11");
    for (const message_id of ids) {
      const mail = await call("read_email", { account: "receiver", message_id });
      if (!mail.includes("发票.txt")) {
        expect(mail).toContain("https://example.com/receipt");
        links++;
        continue;
      }
      const args = { account: "receiver", message_id, attachment_id: "2", save_to: month };
      const saved = JSON.parse(await call("download_attachment", args));
      expect(saved.status).toBe("downloaded");
      expect(saved.path.startsWith(month + "/")).toBe(true);
      expect(saved.filename).toContain("发票");
      const repeated = JSON.parse(await call("download_attachment", args));
      expect(repeated.status).toBe("exists");
      expect(repeated.path).toBe(saved.path);
      paths.push(saved.path);
    }
    expect(links).toBe(1);
    expect(new Set(paths).size).toBe(2);
    expect(paths.map(path => readFileSync(path, "utf8")).sort()).toEqual(["synthetic document 0", "synthetic document 1"]);
    const invoices = (await control({})).received.filter((mail: any) => mail.subject.startsWith("隔离发票"));
    expect(invoices.every((mail: any) => mail.unread)).toBe(true);
  }, 30_000);

  it("saves the complete small IMAP section when a range overreads, and refuses a truncated section", async () => {
    await control({ seed: "attachment-size" });
    const subject = "synthetic attachment size";
    const { id } = await readInbox(subject);
    const destination = join(directory, "invoices", "attachment-size");
    mkdirSync(destination, { recursive: true });
    const args = { account: "receiver", message_id: id, attachment_id: "2", save_to: destination };
    try {
      await setFaults("truncated-section");
      const failure = await client.callTool({ name: "download_attachment", arguments: args });
      expect(failure.isError).toBe(true);
      expect(JSON.stringify(failure.content)).toContain("Incomplete attachment");
      expect(readdirSync(destination)).toEqual([]);
      await setFaults("range-extra-octet");
      const saved = JSON.parse(await call("download_attachment", args));
      expect(saved.status).toBe("downloaded");
      expect(readFileSync(saved.path).equals(Buffer.from("票".repeat(19)))).toBe(true);
      const received = (await control({})).received.find((item: any) => item.subject === subject);
      expect(received.unread).toBe(true);
    } finally { await setFaults(); }
  });

});

it("keeps ordinary reads unread and explicitly changes one stable UID across stdio reconnects", async () => {
  await control({ seed: "attachment-size" });
  const account = "receiver";
  const subject = "synthetic attachment size";
  const search = () => call("search_emails", { account, folder: "INBOX", subject, max_results: 1 });
  const initial = await search();
  const id = /\*\*(imap-[\w-]+)\*\*/.exec(initial)?.[1];
  expect(id).toBeTruthy();
  expect(initial).toContain("**Read status:** unread");
  const target = { account, message_id: id };
  expect(await call("read_email", target)).toContain("**Read status:** unread");
  await reconnect();
  expect(await search()).toContain("**Read status:** unread");
  await call("mark_read", { ...target, read: true });
  await reconnect();
  expect(await call("read_email", target)).toContain("**Read status:** read");
  expect((await control({})).received.at(-1).unread).toBe(false);
  await call("mark_read", { ...target, read: false });
  await reconnect();
  expect(await search()).toContain("**Read status:** unread");
  expect((await control({})).received.at(-1).unread).toBe(true);
});
