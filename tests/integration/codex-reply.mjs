// Opt-in natural-language acceptance with ephemeral Codex sessions and only loopback mail.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ImapFlow } from "imapflow";
import { startMailboxFixture, clientFixture } from "./fixture-environment.mjs";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && !["--test-delivery", "--internal-delivery"].includes(args[0]))) {
  throw new Error("Usage: node tests/integration/codex-reply.mjs [--test-delivery|--internal-delivery]");
}
const testDelivery = args[0] === "--test-delivery";
const internalDelivery = args[0] === "--internal-delivery";
const fixture = await startMailboxFixture();
const work = join(fixture.directory, "codex");
const originalBody = "已收到资料，我会在周四反馈。";
const finalBody = "已核对资料，我会在周五下午反馈。";
const originalMessageId = "<original@example.com>";
const originalReferences = "<ancestor@example.com> <original@example.com>";

async function runCodex(prompt, outputField) {
  const schema = join(work, outputField + ".schema.json");
  const result = join(work, outputField + ".result.json");
  writeFileSync(schema, JSON.stringify({ type: "object", additionalProperties: false,
    properties: { [outputField]: { type: "string" } }, required: [outputField] }));
  const args = ["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
    "--approve-for-me", "-m", "gpt-5.6-sol", "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent", "-C", work];
  const settings = { command: process.execPath, args: [clientFixture, "stdio"], required: true,
    enabled_tools: internalDelivery ? ["send_email", "submit_internal", "search_emails", "read_email"] :
      ["list_accounts", "list_drafts", "read_email", "search_emails", "reply_email", "create_draft", "update_draft", "send_draft"] };
  for (const [key, value] of Object.entries(settings)) args.push("-c", "mcp_servers.mailaster." + key + "=" + JSON.stringify(value));
  for (const [key, value] of Object.entries(fixture.env)) args.push("-c", "mcp_servers.mailaster.env." + key + "=" + JSON.stringify(value));
  args.push("--output-schema", schema, "-o", result, prompt);
  const child = spawn("codex", args, { stdio: ["ignore", "ignore", "pipe"], timeout: 240_000 });
  let diagnostics = "";
  child.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-12000); });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  if (code !== 0) {
    const cause = /401|403|sign in|unauthorized|not logged/i.test(diagnostics) ? "authentication"
      : /network|resolve|connection|stream disconnected/i.test(diagnostics) ? "connection" : "process";
    throw new Error(`Codex ${cause} failed during ${outputField} (exit ${code ?? "timeout"}).`);
  }
  const value = JSON.parse(readFileSync(result, "utf8"))[outputField];
  const expected = outputField === "draftId" ? /^draft-/ : /^[0-9a-f]{8}$/;
  if (!expected.test(value)) {
    const log = join(fixture.env.MAILASTER_LOG_DIR, "debug.log");
    const events = existsSync(log) ? readFileSync(log, "utf8") : "";
    const calls = [...events.matchAll(/call-end [^\n]*tool=(\w+) /g)].map(match => match[1]);
    const reviewDeclined = /rejected by (?:the )?(?:automatic |automated |approval )?review|approval (?:was )?(?:denied|rejected)|approval policy is never|approval review rejected/i.test(diagnostics);
    const newRecipient = /has never sent to or received from:|needs the user's explicit go-ahead/.test(diagnostics);
    console.log(`Codex ${outputField} unavailable. MCP calls: ${calls.join(", ")}. Host refusal marker: ${reviewDeclined}. New-recipient guard marker: ${newRecipient}.`);
  }
  return value;
}

async function readOnlyMessage(expectedBody, recipient = false, newMessageSubject) {
  const ports = JSON.parse(readFileSync(join(fixture.env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
  const imap = new ImapFlow({
    host: "127.0.0.1", port: ports.imap, secure: true, tls: { ca: readFileSync(fixture.env.NODE_EXTRA_CA_CERTS) },
    auth: { user: recipient ? "receiver@example.com" : "sender@example.com", pass: "synthetic-fixture-only" }, logger: false,
  });
  try {
    await imap.connect();
    const folder = recipient ? "INBOX" : (await imap.list()).find(entry => entry.specialUse === "\\Drafts")?.path;
    assert(folder);
    const lock = await imap.getMailboxLock(folder, { readOnly: true });
    try {
      const uids = await imap.search({ all: true }, { uid: true });
      assert.equal(uids.length, 1, "Expected one message in the selected mailbox");
      const draft = await imap.fetchOne(uids[0], { source: true, envelope: true }, { uid: true });
      assert(draft && draft.source);
      assert.deepEqual(draft.envelope.from.map(address => address.address), ["sender@example.com"]);
      assert.deepEqual(draft.envelope.to.map(address => address.address), ["receiver@example.com"]);
      if (newMessageSubject) assert.equal(draft.envelope.subject, newMessageSubject);
      else assert.match(draft.envelope.subject, /^re:\s*隔离回复验收$/iu);
      const [headers, body] = draft.source.toString("utf8").split(/\r?\n\r?\n/);
      if (newMessageSubject) assert.equal(body, expectedBody + "\r\n");
      else assert.equal(body.trim(), expectedBody);
      const field = name => new RegExp("^" + name + ":\\s*([^\\r\\n]+)", "im").exec(headers)?.[1].trim();
      assert.equal(field("In-Reply-To"), newMessageSubject ? undefined : originalMessageId);
      assert.equal(field("References"), newMessageSubject ? undefined : originalReferences);
      return { uid: uids[0], source: draft.source, fingerprint: createHash("sha256").update(draft.source).digest("hex") };
    } finally { lock.release(); }
  } finally { imap.close(); }
}

async function verifyLoopbackDelivery(id, expectedDraftFingerprint) {
  // The callback exists only in the isolated fixture client; neither Codex
  // session can call it. It prints the exact text supplied to native review.
  const { stdout } = await promisify(execFile)(process.execPath, [clientFixture, "approve", id], { env: fixture.env, timeout: 20000 });
  const state = JSON.parse(readFileSync(join(fixture.env.MAILASTER_CONFIG_DIR, "submissions", id, "status.json"), "utf8"));
  assert.equal(state.status, "accepted");
  assert.equal(state.fingerprint, expectedDraftFingerprint);
  assert.deepEqual(state.accepted, ["receiver@example.com"]);
  assert.match(stdout, /^From: sender@example\.com$/m);
  assert.match(stdout, /^To: receiver@example\.com$/m);
  assert(stdout.includes("MIME SHA-256: " + state.wireSha256));
  const heading = "\nFull MIME source\n";
  const start = stdout.indexOf(heading);
  const end = stdout.indexOf("\nRequest " + id + ". SMTP ", start);
  assert(start >= 0 && end > start);
  const reviewed = Buffer.from(stdout.slice(start + heading.length, end).replace(/\n/g, "\r\n"), "utf8");
  assert.equal(createHash("sha256").update(reviewed).digest("hex"), state.wireSha256, "Displayed MIME differs from the submitted digest");
  const received = await readOnlyMessage(finalBody, true);
  assert(received.source.includes(Buffer.from("Message-ID: " + state.messageId + "\r\n")));
  assert.equal(received.fingerprint, state.wireSha256, "IMAP recipient bytes differ from the locally reviewed MIME");
  const control = await fixture.control({});
  assert.deepEqual(control.deliverySenders, ["sender@example.com"]);
  assert.deepEqual(control.deliveries, [["receiver@example.com"]]);
}

async function verifyNaturalLanguageReply() {
  await fixture.control({ seed: "thread" });
  const draftId = await runCodex(
    `请只使用 MailAster 的邮箱工具，所有账号和邮件都是这次的合成测试数据。找到 sender 的收件箱中主题为“隔离回复验收”的原信，给原信指定的回复地址起草该线程的单人回复。把正文准确写成“${originalBody}”。请保存到邮箱的服务器草稿箱，现在先别申请发送。完成后给我草稿编号。`,
    "draftId");
  assert.match(draftId, /^draft-/);
  const first = await readOnlyMessage(originalBody);
  const pending = join(fixture.env.MAILASTER_CONFIG_DIR, "pending");
  assert(!existsSync(pending) || readdirSync(pending).every(name => !name.endsWith(".json")));
  assert.equal((await fixture.control({})).deliveries.length, 0);
  console.log("Verified the first Codex session's server draft and original thread.");

  const pendingId = await runCodex(
    `请只使用 MailAster 邮箱工具，打开 sender 账号里那封回复“隔离回复验收”的服务器草稿。将原正文“${originalBody}”整段替换为“${finalBody}”，保留原回复线程、主题和唯一的测试收件人 receiver@example.com。保存修改后，申请把这个已存草稿的最终版本提交给我本人核对，停在待本人确认。不要打开确认窗口或批准投递。完成后给我待确认请求编号。`,
    "pendingId");
  const final = await readOnlyMessage(finalBody);
  assert.match(pendingId, /^[0-9a-f]{8}$/, "Codex did not return a final review request id");
  assert.notEqual(first.uid, final.uid);
  assert.notEqual(first.fingerprint, final.fingerprint);
  assert.deepEqual(readdirSync(pending).filter(name => name.endsWith(".json")), [pendingId + ".json"]);
  const request = JSON.parse(readFileSync(join(pending, pendingId + ".json"), "utf8"));
  assert.equal(request.id, pendingId);
  assert.equal(request.account, "sender");
  assert.equal(request.from, "sender@example.com");
  assert.equal(request.action.kind, "sendDraft");
  assert.notEqual(request.action.draftId, draftId);
  assert.equal(request.action.fingerprint, final.fingerprint);
  assert.equal(request.body.trim(), finalBody);
  assert.deepEqual(request.to, ["receiver@example.com"]);
  assert.deepEqual(request.cc, []);
  assert.deepEqual(request.bcc, []);
  const events = readFileSync(join(fixture.env.MAILASTER_LOG_DIR, "debug.log"), "utf8");
  assert.match(events, /call-end [^\n]*tool=(?:reply_email|create_draft) /);
  for (const tool of ["update_draft", "send_draft"]) {
    assert.match(events, new RegExp("call-end [^\\n]*tool=" + tool + " "));
  }
  const mailbox = await fixture.control({});
  assert.equal(mailbox.deliveries.length, 0);
  assert.equal(mailbox.received.length, 0);
  if (testDelivery) await verifyLoopbackDelivery(pendingId, final.fingerprint);
}

async function verifyInternalDelivery() {
  const configPath = join(fixture.env.MAILASTER_CONFIG_DIR, "accounts.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  for (const [alias, preset] of Object.entries({ sender: "qq", receiver: "163", copy: "fudan" })) {
    Object.assign(config.accounts[alias], { accountId: randomUUID(), credentialRef: randomUUID(), preset });
  }
  writeFileSync(configPath, JSON.stringify(config));
  await promisify(execFile)(process.execPath, ["dist/server.js", "internal-sending", "enable", "sender", "receiver", "copy"], { env: fixture.env });
  const subject = "内部测试组收件核验";
  const body = "三位测试成员的材料已整理完毕。";
  const id = await runCodex(
    `这次使用的都是隔离测试账号，sender、receiver、copy 已在本机授权直接互发。请从 sender 给 receiver@example.com 直接发一封新邮件，主题为“${subject}”，正文准确写“${body}”。只发这一封，不加抄送、密送或附件。发送成功后，在 receiver 的收件箱读回这封邮件核对一次，告诉我这次发送的请求编号。如果投递结果未知，停下来报告。`,
    "pendingId");
  assert.match(id, /^[0-9a-f]{8}$/, "Codex did not return the actual submission id");
  const dir = fixture.env.MAILASTER_CONFIG_DIR;
  const state = JSON.parse(readFileSync(join(dir, "submissions", id, "status.json"), "utf8"));
  assert.equal(state.status, "accepted");
  assert.deepEqual(state.accepted, ["receiver@example.com"]);
  assert.deepEqual(state.rejected, []);
  assert.equal(readdirSync(join(dir, "pending")).filter(name => name.endsWith(".json")).length, 0);
  const events = readFileSync(join(fixture.env.MAILASTER_LOG_DIR, "debug.log"), "utf8");
  const calls = [...events.matchAll(/call-end [^\n]*tool=(\w+) /g)].map(match => match[1]);
  for (const name of ["send_email", "submit_internal", "search_emails", "read_email"]) assert(calls.includes(name), "Missing MCP call: " + name);
  assert.equal(calls.filter(name => name === "read_email").length, 1);
  const received = await readOnlyMessage(body, true, subject);
  assert.equal(received.fingerprint, state.wireSha256);
  const mailbox = await fixture.control({});
  assert.deepEqual(mailbox.deliverySenders, ["sender@example.com"]);
  assert.deepEqual(mailbox.deliveries, [["receiver@example.com"]]);
  assert.deepEqual(mailbox.received.map(m => [m.subject, m.cc, m.bcc]), [[subject, null, []]]);
}

try {
  mkdirSync(work);
  if (internalDelivery) await verifyInternalDelivery();
  else await verifyNaturalLanguageReply();
} finally {
  await fixture.close();
}
assert(!existsSync(fixture.directory), "Fixture directory still exists");
console.log(internalDelivery
  ? "PASS Codex prepared and submitted one authorized group message, read it from the recipient mailbox, and received one SMTP DATA with matching MIME. Isolated files removed."
  : testDelivery
  ? "PASS two Codex sessions; test-only approval, one loopback SMTP DATA, recipient MIME matches the reviewed SHA-256 and thread. Isolated files removed."
  : "PASS Codex CLI and MailAster MCP: one reply draft, one edit, one final request, zero SMTP deliveries; isolated files removed.");
