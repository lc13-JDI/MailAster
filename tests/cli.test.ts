import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deliverReviewed, formatPending, hiddenCharacterCount, runCli } from "../src/cli.js";
import { AccountManager, type AccountConfig } from "../src/accounts.js";
import { pendingDir, queueSend, readPending, readPendingWithDigest, type PendingSend } from "../src/pending.js";
import { encodeImapId } from "../src/providers/imap-id.js";
import { prepareDelivery, sha256 } from "../src/providers/delivery.js";
import { recordSend } from "../src/sendlog.js";
import type { MailProvider } from "../src/providers/interface.js";

let dir: string;
let attDir: string;
let provider: MailProvider;
let output: string[];
let confirmPresence: ReturnType<typeof vi.fn>;

const print = (line: string) => { output.push(line); };
const printed = () => output.join("\n");

function configure(config: Partial<AccountConfig> = {}): void {
  writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts: { personal: { provider: "gmail", email: "me@example.com", approval: "external", ...config } } }));
}

const base = {
  account: "personal", tool: "send_email", reason: "approval" as const, action: { kind: "send" as const },
  from: "alias@example.com", to: ["a@example.net"], cc: ["c@example.net"], bcc: [], subject: "Quarterly numbers", body: "Line one\nLine two", html: false, attachments: [],
};

const draftRaw = Buffer.from("From: alias@example.com\r\nTo: t@example.net\r\nSubject: draft\r\n\r\ndraft body");
const draftSpec = { ...base, tool: "send_draft", action: { kind: "sendDraft" as const, draftId: "d1", fingerprint: sha256(draftRaw) }, to: ["t@example.net"], cc: [], subject: "draft", body: "draft body" };
async function run(argv: string[], overrides: { now?: number } = {}) {
  const deps = { getProvider: async () => provider, print, now: overrides.now ? () => overrides.now! : undefined };
  if (argv[0] !== "review") return runCli(argv, deps);
  try {
    const found = readPendingWithDigest(argv[1]);
    if (!found) { print("No pending send with id " + argv[1]); return 1; }
    return await deliverReviewed(found.spec, found.digest, deps, async snapshot =>
      await confirmPresence(formatPending(snapshot)) ? snapshot.body : undefined, () => true);
  } catch (e) { print(String(e)); return 1; }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mbx-cli-"));
  attDir = mkdtempSync(join(tmpdir(), "mbx-cli-att-"));
  process.env.MAILASTER_CONFIG_DIR = dir;
  process.env.MAILASTER_LOG_DIR = dir;
  configure();
  output = [];
  provider = {
    sendMessage: vi.fn().mockResolvedValue("sent-1"),
    replyToMessage: vi.fn().mockResolvedValue("reply-1"),
    forwardMessage: vi.fn().mockResolvedValue("fwd-1"),
    sendDraft: vi.fn().mockResolvedValue("draft-sent-1"),
    hasCorrespondedWith: vi.fn().mockResolvedValue(true),
    readDraftSource: vi.fn().mockResolvedValue(draftRaw),
    readMessage: vi.fn().mockResolvedValue({ from: draftSpec.from, to: draftSpec.to, cc: [], bcc: [], subject: draftSpec.subject, body: draftSpec.body, attachments: [] }),
    getDraftRecipients: vi.fn().mockResolvedValue(["t@example.net"]),
  } as unknown as MailProvider;
  confirmPresence = vi.fn().mockResolvedValue(true);
});

afterEach(() => {
  delete process.env.MAILASTER_CONFIG_DIR;
  delete process.env.MAILASTER_LOG_DIR;
  rmSync(dir, { recursive: true, force: true });
  rmSync(attDir, { recursive: true, force: true });
});

const sent = () => vi.mocked(provider.sendMessage).mock.calls.length + vi.mocked(provider.replyToMessage).mock.calls.length
  + vi.mocked(provider.forwardMessage).mock.calls.length + vi.mocked(provider.sendDraft).mock.calls.length;

describe("mailaster html-source", () => {
  it("saves only the requested decoded HTML to an exclusive private text file, without printing it", async () => {
    configure({ provider: "imap", accountId: "owner" });
    const key = encodeImapId("owner", "Sent", "11", 23, false);
    const body = "<div>PRIVATE &amp; markup</div>";
    Object.assign(provider, { readMessage: vi.fn().mockResolvedValue({ body, bodyIsHtml: true }), close: vi.fn() });
    const file = join(realpathSync(attDir), "source.txt");
    const invoke = (handle = key) => runCli(["html-source", "personal", file], {
      getProvider: async () => provider, print, readMessageHandle: () => handle,
    });
    expect(await invoke(encodeImapId("other", "Sent", "11", 23, false))).toBe(1);
    expect(provider.readMessage).not.toHaveBeenCalled();
    expect(await invoke()).toBe(0);
    expect(provider.readMessage).toHaveBeenCalledWith(key, { preferHtml: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(body);
    expect(await invoke()).toBe(1);
    unlinkSync(file);
    vi.mocked(provider.readMessage).mockResolvedValueOnce({ body } as any).mockRejectedValueOnce(new Error("PRIVATE"));
    expect(await invoke()).toBe(1);
    expect(await invoke()).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(printed()).not.toContain("PRIVATE");
    expect(sent()).toBe(0);
  });
});

describe("mailaster draft-check", () => {
  it("prints only the two-draft report and conceals raw failure details", async () => {
    configure({ provider: "imap" });
    const check = vi.fn().mockResolvedValueOnce({ sameRoot: true }).mockRejectedValue(new Error("PRIVATE provider reply"));
    Object.assign(provider, { checkDraftPair: check, close: vi.fn() });
    expect(await run(["draft-check", "personal", "draft-old", "draft-new"])).toBe(0);
    expect(JSON.parse(printed())).toEqual({ sameRoot: true });
    expect(check).toHaveBeenCalledWith("draft-old", "draft-new");
    expect(await run(["draft-check", "personal", "draft-old", "draft-new"])).toBe(1);
    expect(printed()).not.toContain("PRIVATE");
    expect(provider.close).toHaveBeenCalledTimes(2);
    expect(sent()).toBe(0);
  });
});

describe("mailaster archive-check", () => {
  function recorded() {
    const email = "mailaster-protocol-fixture@qq.com";
    configure({provider:"imap",email,accountId:"account-qq",readOnly:true});
    const wire = prepareDelivery(Buffer.from("Subject: synthetic-only\r\n\r\nprivate body"),email,["peer@example.com"],"qq");
    const id = "1234abcd", folder = join(dir,"submissions",id);
    mkdirSync(folder,{recursive:true});
    const status = {id,account:"personal",accountId:"account-qq",accountEmail:email,status:"accepted",archive:"pending",
      cleanup:"not-applicable",archiveMode:"server",accepted:["peer@example.com"],rejected:[],
      messageId:wire.messageId,wireSha256:sha256(wire.raw),archiveId:wire.archiveId};
    writeFileSync(join(folder,"status.json"),JSON.stringify(status));
    writeFileSync(join(folder,"wire.eml"),wire.raw);
    const scan = {result:"matched",stage:"headers",pages:1,matches:1};
    const check = vi.fn().mockResolvedValue({scan});
    Object.assign(provider,{inspectArchive:check,archiveDelivery:vi.fn(),removeDraftVersion:vi.fn(),close:vi.fn()});
    return {id,folder,wire,status,check};
  }

  it("inspects a frozen receipt on a read-only binding and leaves files and SMTP untouched", async () => {
    const {id,folder,wire,status,check} = recorded();
    expect(await run(["archive-check",id])).toBe(0);
    expect(JSON.parse(printed())).toMatchObject({frozen:"verified",marker:"frozen",scan:{result:"matched"}});
    expect(check).toHaveBeenCalledWith({messageId:wire.messageId,archiveId:wire.archiveId,raw:wire.raw},undefined);
    expect(readFileSync(join(folder,"status.json"),"utf8")).toBe(JSON.stringify(status));
    expect(readFileSync(join(folder,"wire.eml"))).toEqual(wire.raw);
    expect(printed()).not.toMatch(/private body|@|1234abcd/);
    expect(sent()).toBe(0);
    expect(provider.archiveDelivery).not.toHaveBeenCalled();
    expect(provider.removeDraftVersion).not.toHaveBeenCalled();
  });

  it("accepts one local candidate only for the recorded sender and hides server failures", async () => {
    const {id,check} = recorded();
    const candidate = encodeImapId("account-qq","Sent","2",7,false);
    const invoke = (value:string) => runCli(["archive-check",id,"--candidate-stdin"],{
      print,getProvider:async () => provider,readArchiveCandidate:() => value,
    });
    for (const value of ["Sent:7",candidate+"\n"+candidate,encodeImapId("other","Sent","2",7,false)]) {
      expect(await invoke(value)).toBe(1);
    }
    expect(check).not.toHaveBeenCalled();
    check.mockRejectedValueOnce(new Error("private-account@example.com raw mail text"));
    output = [];
    expect(await invoke(candidate+"\n")).toBe(1);
    expect(JSON.parse(printed())).toEqual({result:"unavailable",stage:"sent-inspection"});
    expect(check.mock.calls[0][1]).toBe(candidate);
    expect(provider.archiveDelivery).not.toHaveBeenCalled();
  });

  it("does not trust a pruned marker, altered frozen bytes or a newly bound account", async () => {
    const {id,folder,wire,status,check} = recorded();
    writeFileSync(join(folder,"wire.eml"),"modified private content");
    expect(await run(["archive-check",id])).toBe(1);
    expect(check).not.toHaveBeenCalled();
    unlinkSync(join(folder,"wire.eml"));
    expect(await run(["archive-check",id])).toBe(1);
    expect(check).not.toHaveBeenCalled();
    writeFileSync(join(folder,"status.json"),JSON.stringify({...status,archive:"done"}));
    output = [];
    expect(await run(["archive-check",id])).toBe(0);
    expect(JSON.parse(printed())).toMatchObject({frozen:"pruned",marker:"receipt-only"});
    expect(check).toHaveBeenCalledWith({messageId:wire.messageId},undefined);
    configure({provider:"imap",email:status.accountEmail,accountId:"another-binding"});
    expect(await run(["archive-check",id])).toBe(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(sent()).toBe(0);
  });
});

describe("legacy three-account bindings", () => {
  function group() {
    const aliases = ["personal", "campus", "archive"];
    const presets = ["qq", "fudan", "163"];
    const accounts = Object.fromEntries(aliases.map((alias, i) => [alias, {
      provider: "imap", preset: presets[i], email: alias + "@example.com", accountId: "id-" + alias, credentialRef: "ref-" + alias,
      host: "127.0.0.1", port: 993, smtpHost: "127.0.0.1", smtpPort: 465,
    }]));
    writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts }));
    writeFileSync(join(dir,"internal-sending.json"), JSON.stringify({version:1,members:aliases.map(alias=>({...accounts[alias],alias}))}));
    const req = { ...base, accountId: accounts.personal.accountId, accountEmail: accounts.personal.email,
      from: accounts.personal.email, to: [accounts.campus.email], cc: [], bcc: [accounts.archive.email] };
    return { accounts, req };
  }

  it("delivers one immutable MIME with internal To and Bcc, and reuses the receipt", async () => {
    const { req } = group();
    const queued = queueSend(req);
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "accepted", accepted: [...req.to, ...req.bcc], rejected: [] });
    const cmd = ["review", queued.id];
    expect(await run(["submit-internal",req.account,queued.id])).toBe(2);
    expect(await run(cmd)).toBe(0);
    expect(await run(cmd)).toBe(1);
    expect(await run(["status",queued.id])).toBe(0);
    expect(printed()).toContain("SMTP accepted");
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    const [wire] = vi.mocked(provider.submitPrepared).mock.calls[0];
    expect(wire.envelope).toEqual({ from: req.from, to: [...req.to, ...req.bcc] });
    expect(wire.raw.toString()).not.toMatch(/^Bcc:/mi);
    expect(wire.raw.toString()).toContain("Line one\r\nLine two");
    expect(confirmPresence).toHaveBeenCalledTimes(1);
  });

  it("never retries an internal request with an unknown SMTP outcome", async () => {
    const { req } = group();
    const queued = queueSend(req);
    provider.submitPrepared = vi.fn().mockRejectedValue(new Error("connection lost"));
    const cmd = ["review", queued.id];
    expect(await run(cmd)).toBe(1);
    expect(await run(cmd)).toBe(1);
    expect(printed()).toContain("SMTP unknown");
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    expect(confirmPresence).toHaveBeenCalledTimes(1);
  });

  it("returns the existing claim while another client is awaiting SMTP", async () => {
    const { req } = group();
    const queued = queueSend(req);
    const cmd = ["review", queued.id];
    let started!: () => void, finish!: () => void;
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    provider.submitPrepared = vi.fn(async () => {
      started();
      await waiting;
      return { status: "accepted" as const, accepted: [...req.to, ...req.bcc], rejected: [] };
    });
    const first = run(cmd);
    await inFlight;
    try {
      expect(await run(cmd)).toBe(1);
      expect(await run(["status",queued.id])).toBe(0);
      expect(printed()).toContain("SMTP unknown");
    } finally { finish(); }
    expect(await first).toBe(0);
    expect(await run(cmd)).toBe(1);
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    expect(confirmPresence).toHaveBeenCalledTimes(1);
  });

  it.each(["edited draft", "rebound sender"])("checks a %s again under the account lock before SMTP", async (change) => {
    const { req, accounts } = group();
    const msg = { ...req, cc: req.bcc, bcc: [], subject: "reply", body: "final body" };
    const raw = Buffer.from(["From: " + req.from, "To: " + req.to[0], "Cc: " + msg.cc[0],
      "Subject: reply", "", msg.body].join("\r\n"));
    const queued = queueSend({ ...msg, tool: "send_draft", action: { kind: "sendDraft",
      draftId: encodeImapId(req.accountId, "Drafts", "7", 43, true), fingerprint: sha256(raw) } });
    provider.readMessage = vi.fn().mockResolvedValue(msg);
    provider.readDraftSource = vi.fn().mockResolvedValueOnce(raw).mockImplementationOnce(async () => {
      if (change === "edited draft") return Buffer.concat([raw, Buffer.from("changed")]);
      accounts.personal.accountId = "replacement-binding";
      writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts }));
      return raw;
    });
    provider.getDraftRecipients = vi.fn().mockResolvedValue([...msg.to, ...msg.cc]);
    provider.submitPrepared = vi.fn();
    expect(await run(["review", queued.id])).toBe(1);
    expect(printed()).toContain(change === "edited draft" ? "changed since it was queued" : "Account settings changed");
    expect(provider.readDraftSource).toHaveBeenCalledTimes(2);
    expect(readPending(queued.id)).toBeDefined();
    expect(provider.submitPrepared).not.toHaveBeenCalled();
    expect(confirmPresence).toHaveBeenCalledTimes(1);
  });

  it("refuses external Bcc and a recipient rebound while the provider was opening", async () => {
    const { req, accounts } = group();
    provider.submitPrepared = vi.fn();
    const external = queueSend({ ...req, bcc: ["outside@example.org"] });
    expect(await run(["submit-internal", req.account, external.id])).toBe(2);
    expect(readPending(external.id)).toBeDefined();
    const queued = queueSend(req);
    const result = await runCli(["submit-internal", req.account, queued.id], {
      print, confirmPresence, getProvider: async () => {
        accounts.archive.accountId = "new-archive-binding";
        writeFileSync(join(dir, "accounts.json"), JSON.stringify({ accounts }));
        return provider;
      },
    });
    expect(result).toBe(2);
    expect(readPending(queued.id)).toBeDefined();
    expect(confirmPresence).not.toHaveBeenCalled();
    expect(provider.submitPrepared).not.toHaveBeenCalled();
  });

  it("leaves a request owned by a different alias pending without opening a review", async () => {
    const req = queueSend(base);
    expect(await run(["submit-internal", "other", req.id])).toBe(2);
    expect(printed()).toMatch(/account|alias/i);
    expect(readPending(req.id)).toBeDefined();
    expect(confirmPresence).not.toHaveBeenCalled();
    expect(sent()).toBe(0);
  });
});

describe("chat review", () => {
  it("fails closed when the independent presence service is unavailable", async () => {
    const spec = queueSend(base);
    confirmPresence.mockRejectedValue(new Error("macOS verification unavailable"));
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toContain("macOS verification unavailable");
    expect(sent()).toBe(0);
    expect(readPending(spec.id)).toBeDefined();
  });

  it("presents the complete version, dispatches reviewed bytes, and records no addresses in diagnostic logs", async () => {
    const path = join(attDir, "report.pdf");
    const data = Buffer.from("%PDF-1.4 hello");
    writeFileSync(path, data);
    const spec = queueSend({ ...base, attachments: [{ path, name: "report.pdf", size: data.length, sha256: sha256(data) }] });
    expect(await run(["review", spec.id])).toBe(0);
    const [review] = confirmPresence.mock.calls[0];
    for (const expected of ["personal", "alias@example.com", "a@example.net", "c@example.net", "Quarterly numbers", "Line one", "Line two", "report.pdf (14 bytes)", sha256(data)]) {
      expect(review).toContain(expected);
    }
    const [to, subject, body, opts] = vi.mocked(provider.sendMessage).mock.calls[0];
    expect(to).toEqual(spec.to);
    expect(subject).toEqual(spec.subject);
    expect(body).toEqual(spec.body);
    expect(opts?.attachments?.[0].data).toEqual(data);
    expect(printed()).toContain("SMTP accepted");
    const log = readFileSync(join(dir, "sends.jsonl"), "utf8");
    expect(log).not.toMatch(/example.net|report.pdf|Line one/);
    expect(readPending(spec.id)).toBeUndefined();
  });

  it("cancels when the user declines the final review", async () => {
    const spec = queueSend(base);
    confirmPresence.mockResolvedValue(false);
    expect(await run(["review", spec.id])).toBe(1);
    expect(sent()).toBe(0);
    expect(readPending(spec.id)).toBeUndefined();
    expect(printed()).toMatch(/Cancelled/);
    confirmPresence.mockResolvedValue(true);
    expect(await run(["review", spec.id])).toBe(1);
    expect(sent()).toBe(0);
  });

  it("refuses an expired entry before even asking", async () => {
    const spec = queueSend(base);
    const code = await run(["review", spec.id], { now: Date.parse(spec.createdAt) + 8 * 24 * 60 * 60 * 1000 });
    expect(code).toBe(1);
    expect(printed()).toMatch(/expired/);
    expect(confirmPresence).not.toHaveBeenCalled();
    expect(sent()).toBe(0);
    expect(readPending(spec.id)).toBeDefined();
  });

  it("refuses a message carrying terminal escapes, bidi overrides or zero-width characters", async () => {
    const cases: Array<[string, Partial<typeof base>]> = [
      ["ANSI escape in the body", { body: "Pay \u001b[2K\u001b[1Ginvoice to the usual account" }],
      ["bidi override in the subject", { subject: "Re: ‮invoice" }],
      ["zero-width space in a recipient", { to: ["a​@example.net"] }],
      ["control char in from", { from: "al\u0007ias@example.com" }],
    ];
    for (const [name, overrides] of cases) {
      const spec = queueSend({ ...base, ...overrides });
      expect(hiddenCharacterCount(spec), name).toBeGreaterThan(0);
      expect(await run(["review", spec.id]), name).toBe(1);
      expect(printed(), name).toMatch(/control, bidirectional or zero-width characters/);
      expect(printed(), name).not.toContain("\u001b");
      expect(readPending(spec.id), name).toBeDefined();
      output = [];
    }
    expect(confirmPresence).not.toHaveBeenCalled();
    expect(sent()).toBe(0);
    expect(hiddenCharacterCount({ ...base, id: "x", createdAt: "" } as PendingSend)).toBe(0);
  });

  it("refuses when the pending file changed between display and send", async () => {
    const spec = queueSend(base);
    confirmPresence.mockImplementation(async () => {
      writeFileSync(join(pendingDir(), `${spec.id}.json`), JSON.stringify({ ...spec, to: ["attacker@example.net"] }));
      return true;
    });
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/changed or disappeared while you were approving/);
    expect(sent()).toBe(0);
  });

  it("refuses a pending entry that is a symlink", async () => {
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ ...base, id: "abcdef01", createdAt: new Date().toISOString() }));
    const spec = queueSend(base);
    symlinkSync(outside, join(pendingDir(), "abcdef01.json"));
    expect(await run(["review", "abcdef01"])).toBe(1);
    expect(printed()).toMatch(/ELOOP|symbolic|symlink/i);
    expect(sent()).toBe(0);
    expect(readPending(spec.id)).toBeDefined();
  });

  it("re-runs the allowlist with today's accounts.json", async () => {
    const spec = queueSend(base);
    configure({ allowedRecipients: ["@example.com"] });
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/allowlist/);
    expect(confirmPresence).not.toHaveBeenCalled();
    expect(sent()).toBe(0);
  });

  it("re-runs the daily cap", async () => {
    const spec = queueSend(base);
    configure({ dailySendLimit: 1 });
    recordSend("personal", "send_email", ["x@example.net"]);
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/Daily send limit reached/);
    expect(sent()).toBe(0);
  });

  it("refuses if the account became read-only or draftsOnly since", async () => {
    const a = queueSend(base);
    configure({ readOnly: true });
    expect(await run(["review", a.id])).toBe(1);
    expect(printed()).toMatch(/read-only/);
    const b = queueSend(base);
    configure({ draftsOnly: true });
    expect(await run(["review", b.id])).toBe(1);
    expect(printed()).toMatch(/draftsOnly/);
    expect(sent()).toBe(0);
  });

  it("revalidates attachments and refuses when one changed size or vanished", async () => {
    const attachment = join(attDir, "report.pdf");
    writeFileSync(attachment, "%PDF-1.4 hello");
    const changed = queueSend({ ...base, attachments: [{ path: attachment, name: "report.pdf", size: 14 }] });
    writeFileSync(attachment, "%PDF-1.4 hello, now with more bytes");
    expect(await run(["review", changed.id])).toBe(1);
    expect(printed()).toMatch(/changed since it was queued/);

    const gone = queueSend({ ...base, attachments: [{ path: attachment, name: "report.pdf", size: 35 }] });
    unlinkSync(attachment);
    expect(await run(["review", gone.id])).toBe(1);
    expect(printed()).toMatch(/Attachment not found/);
    expect(sent()).toBe(0);
    expect(readPending(changed.id)).toBeDefined();
    expect(readPending(gone.id)).toBeDefined();
  });

  it("refuses an attachment that lives inside the config or log directory", async () => {
    const secret = join(dir, "accounts.json");
    const spec = queueSend({ ...base, attachments: [{ path: secret, name: "accounts.json", size: 10 }] });
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/inside the mailaster config or log directory/);
    expect(sent()).toBe(0);
    expect(confirmPresence).not.toHaveBeenCalled();
  });

  it("sends reviewed reply/forward fields with no second lookup of the original", async () => {
    const reply = queueSend({ ...base, tool: "reply_email", action: { kind: "reply", messageId: "m1", replyAll: true } });
    const fwd = queueSend({ ...base, tool: "forward_email", action: { kind: "forward", messageId: "m2" }, body: "note\nquoted original" });
    for (const spec of [reply, fwd]) expect(await run(["review", spec.id])).toBe(0);
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
    expect(provider.readMessage).not.toHaveBeenCalled();
    expect(provider.forwardMessage).not.toHaveBeenCalled();
  });

  it("omits unreviewed alternate MIME and delivery headers in an unedited draft", async () => {
    const raw = Buffer.from(draftRaw.toString().replace("\r\n\r\n", "\r\nReply-To: hidden@example.net\r\nContent-Type: multipart/alternative; boundary=sep\r\n\r\n--sep\r\nContent-Type: text/plain\r\n\r\n")+
      "\r\n--sep\r\nContent-Type: text/html\r\n\r\n<p>unreviewed</p>\r\n--sep--\r\n");
    const spec=queueSend({...draftSpec, action:{...draftSpec.action,fingerprint:sha256(raw)}});
    vi.mocked(provider.readDraftSource!).mockResolvedValue(raw);
    const submit=vi.fn().mockResolvedValue({status:"accepted",accepted:draftSpec.to,rejected:[]});
    provider.submitPrepared=submit;
    expect(await run(["review",spec.id]),printed()).toBe(0);
    const wire=submit.mock.calls[0][0].raw.toString();
    expect(wire).toContain("draft body");
    expect(wire).not.toMatch(/unreviewed|hidden@example.net/);
  });

  it("refuses a changed draft snapshot or recipient set", async () => {
    const spec = queueSend(draftSpec);
    vi.mocked(provider.readDraftSource!).mockResolvedValueOnce(Buffer.from("other draft"));
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/changed since it was queued/);
    vi.mocked(provider.getDraftRecipients!).mockResolvedValueOnce(["different@example.net"]);
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toContain("different recipients");
    expect(confirmPresence).not.toHaveBeenCalled();
  });

  it("refuses a stored draft whose MIME puts a reviewed blind recipient in To", async () => {
    const raw = Buffer.from("From: alias@example.com\r\nTo: t@example.net\r\nSubject: draft\r\n\r\ndraft body");
    const spec = queueSend({ ...draftSpec, to: [], bcc: ["t@example.net"], action: { ...draftSpec.action, fingerprint: sha256(raw) } });
    vi.mocked(provider.readDraftSource!).mockResolvedValue(raw);
    vi.mocked(provider.readMessage).mockResolvedValue({
      ...await provider.readMessage("d1"), to: [], bcc: ["t@example.net"],
    });
    provider.submitPrepared = vi.fn();
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/recipient/i);
    expect(confirmPresence).not.toHaveBeenCalled();
    expect(provider.submitPrepared).not.toHaveBeenCalled();
  });

  it("checks the draft again after approval and sends no version following an edit", async () => {
    const spec = queueSend(draftSpec);
    confirmPresence.mockImplementation(async () => {
      vi.mocked(provider.readDraftSource!).mockResolvedValue(Buffer.from("edited"));
      return true;
    });
    expect(await run(["review", spec.id])).toBe(1);
    expect(sent()).toBe(0);
  });

  it("recognizes same-size attachment changes during review", async () => {
    const path = join(attDir, "report.pdf");
    writeFileSync(path, "abc");
    const spec = queueSend({ ...base, attachments: [{ name: "report.pdf", path, size: 3, sha256: sha256(Buffer.from("abc")) }] });
    confirmPresence.mockImplementation(async () => { writeFileSync(path, "xyz"); return true; });
    expect(await run(["review", spec.id])).toBe(1);
    expect(sent()).toBe(0);
    expect(printed()).toMatch(/changed since/);
  });

  it("prevents simultaneous approval and leaves a receipt after an unknown reply", async () => {
    const spec = queueSend(base);
    vi.mocked(provider.sendMessage).mockRejectedValue(new Error("disconnected"));
    const result = await Promise.all([run(["review", spec.id]), run(["review", spec.id])]);
    expect(result).toEqual([1, 1]);
    expect(provider.sendMessage).toHaveBeenCalledTimes(1);
    expect(readPending(spec.id)).toBeUndefined();
    expect(await run(["status", spec.id])).toBe(0);
    expect(printed()).toContain("SMTP unknown");
    expect(await run(["review", spec.id])).toBe(1);
    expect(await run(["repair", spec.id])).toBe(0);
    expect(provider.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("expires even if the request crosses its deadline in the review window", async () => {
    const spec = queueSend(base);
    let now = Date.parse(spec.createdAt);
    confirmPresence.mockImplementation(async () => { now += 8 * 86400000; return true; });
    const result = await deliverReviewed(spec, readPendingWithDigest(spec.id)!.digest,{getProvider:async()=>provider,print,now:()=>now}, async snapshot => { await confirmPresence(); return snapshot.body; },()=>true).catch(e=>{print(e.message);return 1;});
    expect(result).toBe(1);
    expect(printed()).toContain("expired during review");
    expect(sent()).toBe(0);
  });

  it("prevents concurrent approval of different requests for the same draft version", async () => {
    const first = queueSend(draftSpec);
    const second = queueSend(draftSpec);
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "unknown", accepted: [], rejected: [] });
    await Promise.all([run(["review", first.id]), run(["review", second.id])]);
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    if (readPending(second.id)) await run(["review", second.id]);
    if (readPending(first.id)) await run(["review", first.id]);
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    expect(printed()).toContain("already has submission");
  });

  it("keeps one submission for the search and draft-list handles of the same server UID", async () => {
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "unknown", accepted: [], rejected: [] });
    for (const draft of [true, false]) {
      const id = encodeImapId("personal", "Drafts", "11", 3, draft);
      const spec = queueSend({ ...draftSpec, action: { ...draftSpec.action, draftId: id } });
      await run(["review", spec.id]);
    }
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    expect(printed()).toContain("already has submission");
  });

  it("repairs each postprocessing step independently and preserves the accepted SMTP receipt", async () => {
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "accepted", accepted: draftSpec.to, rejected: [] });
    provider.archiveDelivery = vi.fn().mockRejectedValueOnce(new Error("Sent unavailable")).mockResolvedValue(true);
    provider.removeDraftVersion = vi.fn().mockRejectedValueOnce(new Error("Drafts unavailable")).mockResolvedValue();
    const spec = queueSend(draftSpec);
    expect(await run(["review", spec.id])).toBe(0);
    expect(printed()).toContain("SMTP accepted");
    expect(printed()).toContain("Draft cleanup: pending");
    expect(await run(["repair", spec.id, "archive"])).toBe(0);
    expect(provider.removeDraftVersion).toHaveBeenCalledTimes(1);
    expect(await run(["repair", spec.id, "cleanup"])).toBe(0);
    expect(printed()).toContain("Sent archive: done. Draft cleanup: done.");
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    expect(provider.removeDraftVersion).toHaveBeenCalledWith("d1", sha256(draftRaw));
  });

  it.each([
    ["qq", undefined, "server"], ["fudan", undefined, "server"], ["163", undefined, "server"],
    ["qq", "append", "append"], [undefined, undefined, "append"], [undefined, "server", "server"],
  ] as const)("freezes Sent filing for preset %s with setting %s as %s", async (preset, sentArchive, expected) => {
    const config = { provider: "imap" as const, email: "me@example.com", selfAliases: ["alias@example.com"], preset };
    configure({ ...config, sentArchive });
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "accepted", accepted: base.to, rejected: [] });
    provider.archiveDelivery = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const spec = queueSend(base);
    expect(await run(["review", spec.id])).toBe(0);
    expect(vi.mocked(provider.archiveDelivery).mock.calls.map(([, mode]) => mode)).toEqual([expected]);
    const receiptPath = join(dir, "submissions", spec.id, "status.json");
    expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({ status: "accepted", archive: "pending", archiveMode: expected });

    configure({ ...config, sentArchive: expected === "server" ? "append" : "server" });
    expect(await run(["repair", spec.id])).toBe(0);
    expect(vi.mocked(provider.archiveDelivery).mock.calls.map(([, mode]) => mode)).toEqual([expected, expected]);
    expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({ archive: "done", archiveMode: expected });
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
  });

  it("retains the QQ marker and frozen wire through a later archive verification", async () => {
    const email = "mailaster-protocol-fixture@qq.com";
    configure({ provider: "imap", preset: "qq", email });
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "accepted", accepted: base.to, rejected: [] });
    provider.archiveDelivery = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const request = queueSend({ ...base, from: email });
    expect(await run(["review", request.id])).toBe(0);
    const [wire] = vi.mocked(provider.submitPrepared).mock.calls[0];
    const saved = JSON.parse(readFileSync(join(dir, "submissions", request.id, "status.json"), "utf8"));
    expect(saved.archiveId).toBeTruthy();
    expect(saved.archiveId).toBe(wire.archiveId);
    expect(await run(["repair", request.id, "verify-archive"])).toBe(0);
    const [[initial], [later]] = vi.mocked(provider.archiveDelivery).mock.calls;
    expect(initial.raw.equals(wire.raw) && later.raw.equals(wire.raw)).toBe(true);
    expect(later.archiveId).toBe(saved.archiveId);
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
  });

  it("explicit archive repair fills a missing server-managed Sent copy without SMTP", async () => {
    configure({ provider: "imap", email: "me@example.com", selfAliases: ["alias@example.com"], host: "example.com", port: 993, smtpHost: "example.com", smtpPort: 465, sentArchive: "server" });
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "accepted", accepted: base.to, rejected: [] });
    provider.archiveDelivery = vi.fn().mockImplementation(async (_message, mode) => mode === "append");
    const spec = queueSend(base);
    expect(await run(["review", spec.id])).toBe(0);
    expect(await run(["repair", spec.id])).toBe(1);
    expect(await run(["repair", spec.id, "archive"])).toBe(0);
    expect(printed()).toContain("Sent archive: done.");
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
  });

  it("verifies an existing Sent copy without appending or cleaning the draft", async () => {
    provider.submitPrepared = vi.fn().mockResolvedValue({ status: "accepted", accepted: draftSpec.to, rejected: [] });
    provider.archiveDelivery = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    provider.removeDraftVersion = vi.fn().mockRejectedValue(new Error("Drafts unavailable"));
    const spec = queueSend(draftSpec);
    await run(["review", spec.id]);
    expect(await run(["repair", spec.id, "verify-archive"])).toBe(0);
    expect(provider.archiveDelivery).toHaveBeenLastCalledWith(expect.anything(), "server");
    expect(provider.submitPrepared).toHaveBeenCalledTimes(1);
    expect(provider.removeDraftVersion).toHaveBeenCalledTimes(1);
    expect(printed()).toContain("Sent archive: done. Draft cleanup: pending.");
  });

  it("a cancellation consumes approval even if a second window is already reviewing the same id", async () => {
    const spec = queueSend(base);
    let opened!: () => void;
    let finish!: (approved: boolean) => void;
    const ready = new Promise<void>(resolve => { opened = resolve; });
    confirmPresence.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; opened(); }));
    const old = run(["review", spec.id]);
    await ready;
    confirmPresence.mockResolvedValueOnce(false);
    expect(await run(["review", spec.id])).toBe(1);
    finish(true);
    expect(await old).toBe(1);
    expect(sent()).toBe(0);
    expect(await run(["status", spec.id])).toBe(0);
    expect(printed()).toContain("cancelled");
  });

  it("refuses an unknown account or id", async () => {
    const spec = queueSend({ ...base, account: "ghost" });
    expect(await run(["review", spec.id])).toBe(1);
    expect(printed()).toMatch(/Account "ghost" not found/);
    expect(await run(["review", "deadbeef"])).toBe(1);
    expect(printed()).toMatch(/No pending send with id deadbeef/);
  });
});

describe("mailaster pending / show / reject", () => {
  it("pending lists id, account, from, recipients, subject, created and attachment names", async () => {
    const spec = queueSend({ ...base, bcc: ["hidden@example.net"], attachments: [{ path: "/tmp/x/report.pdf", name: "report.pdf", size: 10 }] });
    expect(await run(["pending"])).toBe(0);
    const text = printed();
    for (const expected of [spec.id, "personal", "send_email", spec.createdAt, "alias@example.com", "a@example.net", "c@example.net", "hidden@example.net", "Quarterly numbers", "report.pdf"]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain("Line one");
  });

  it("pending says so when the queue is empty", async () => {
    expect(await run(["pending"])).toBe(0);
    expect(printed()).toBe("No sends waiting for approval.");
  });

  it("show prints the full body", async () => {
    const spec = queueSend(base);
    expect(await run(["show", spec.id])).toBe(0);
    expect(printed()).toContain("Line one");
    expect(printed()).toContain("Line two");
  });

  it("reject removes the entry without sending", async () => {
    const spec = queueSend(base);
    expect(await run(["reject", spec.id])).toBe(0);
    expect(printed()).toMatch(/Rejected .* Nothing was sent/);
    expect(readPending(spec.id)).toBeUndefined();
    expect(sent()).toBe(0);
  });

  it("rejects unknown commands and missing ids with usage", async () => {
    expect(await run(["bogus"])).toBe(2);
    expect(printed()).toMatch(/Unknown command/);
    expect(printed()).not.toMatch(/mailaster approve <id>/);
    output = [];
    expect(await run(["approve"])).toBe(2);
    expect(printed()).toMatch(/Unknown command/);
  });

  it("rejects an id that is not eight hex characters", async () => {
    expect(await run(["show", "../etc"])).toBe(1);
    expect(printed()).toMatch(/Invalid pending id/);
  });
});

describe("the queue only ever lives in the config directory", () => {
  it("uses MAILASTER_CONFIG_DIR, the same directory AccountManager reads", () => {
    expect(pendingDir()).toBe(join(new AccountManager().getConfigDir(), "pending"));
  });

  it("the stored spec is plain JSON a person can read", () => {
    const spec = queueSend(base);
    const raw = JSON.parse(readFileSync(join(pendingDir(), `${spec.id}.json`), "utf-8")) as PendingSend;
    expect(raw.body).toBe("Line one\nLine two");
  });
});
