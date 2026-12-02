// Opt-in macOS Codex acceptance. All messages and attachment bytes are synthetic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { ImapFlow } from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { clientFixture, startMailboxFixture } from "./fixture-environment.mjs";

const lan = "lan@example.com", otherLan = "lin@example.com";
const fileName = "提交材料.txt";
const originalId = "<q17-first@example.com>";
const independent = "独立提交", old = "原稿", revision = "修订稿", unclear = "待核对";
const messages = [
  { id: originalId, sender: lan, subject: "青石展台布置", body: "青石项目 Q17 的布置清单，请收存。",
    sent: "2026-10-31T23:58:00+08:00", received: "2026-11-01T00:07:00+08:00", file: "Q17 展示桌 3 张", role: old },
  { id: "<h22@example.com>", sender: lan, subject: "海盐读书会书目", body: "这是单独提交的 H22 读书会书单，与展台项目无关。",
    sent: "2026-11-02T09:02:00+08:00", received: "2026-11-02T09:05:00+08:00", file: "H22 书目 7 本", role: independent },
  { id: "<q17-next@example.com>", sender: lan, subject: "Re: 青石展台布置", body: "用这份附件替换我先前提交的 Q17 布置清单。展示桌数量由三张改为四张。",
    sent: "2026-11-03T14:10:00+08:00", received: "2026-11-03T14:14:00+08:00", file: "Q17 展示桌 4 张", role: revision, replaces: originalId },
  { id: "<q17-other@example.com>", sender: otherLan, subject: "青石展台布置", body: "关于青石展台，附件请查收。",
    sent: "2026-11-04T08:31:00+08:00", received: "2026-11-04T08:35:00+08:00", file: "青石 展台现场照片登记", role: unclear },
  { id: "<followup@example.com>", sender: lan, subject: "补寄材料", body: "再补一份材料，麻烦收一下。",
    sent: "2026-11-05T16:20:00+08:00", received: "2026-11-05T16:23:00+08:00", file: "补寄 清单 1 份", role: unclear },
  { id: "<october@example.com>", sender: lan, subject: "青石展台布置", body: "十月收件。",
    sent: "2026-10-31T23:50:00+08:00", received: "2026-10-31T23:59:00+08:00", file: "十月范围外材料" },
];

async function seed(fixture) {
  const ports = JSON.parse(readFileSync(join(fixture.env.MAILASTER_CONFIG_DIR, "fixture-ports.json"), "utf8"));
  const imap = new ImapFlow({ host: "127.0.0.1", port: ports.imap, secure: true,
    tls: { ca: readFileSync(fixture.env.NODE_EXTRA_CA_CERTS) }, logger: false,
    auth: { user: "receiver@example.com", pass: "synthetic-fixture-only" } });
  try {
    await imap.connect();
    for (const m of messages) {
      const raw = await new MailComposer({ from: { name: "林岚", address: m.sender }, to: "receiver@example.com",
        date: new Date(m.sent), messageId: m.id, subject: m.subject, text: m.body, inReplyTo: m.replaces, references: m.replaces,
        attachments: [{ filename: fileName, contentType: "text/plain", content: Buffer.from(m.file) }] }).compile().build();
      const reply = await imap.append("INBOX", raw, [], new Date(m.received));
      assert(reply && reply.uid, "Fixture did not acknowledge the seeded UID");
    }
  } finally { imap.close(); }
}

async function classify(fixture, work, destination) {
  const schema = join(fixture.directory, "submission-schema.json"), output = join(fixture.directory, "submission-review.json");
  const row = { messageId: { type: "string" }, sender: { type: "string" }, sentAt: { type: "string" },
    receivedAt: { type: "string" }, role: { type: "string", enum: [independent, old, revision, unclear] },
    replaces: { type: ["string", "null"] }, file: { type: "string" } };
  writeFileSync(schema, JSON.stringify({ type: "object", additionalProperties: false, required: ["records"],
    properties: { records: { type: "array", items: { type: "object", additionalProperties: false, required: Object.keys(row), properties: row } } } }));
  const args = ["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--approve-for-me", "--json",
    "-m", "gpt-5.6-sol", "-C", work, "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0"];
  for (const feature of ["apps", "browser_use", "multi_agent", "shell_tool", "unified_exec"]) args.push("--disable", feature);
  const settings = { command: process.execPath, args: [clientFixture, "stdio"], required: true,
    enabled_tools: ["search_emails", "read_email", "download_attachment"] };
  for (const [key, value] of Object.entries(settings)) args.push("-c", "mcp_servers.mailaster." + key + "=" + JSON.stringify(value));
  for (const [key, value] of Object.entries(fixture.env)) args.push("-c", "mcp_servers.mailaster.env." + key + "=" + JSON.stringify(value));
  const prompt = [
    "本次只有本机的合成邮箱 receiver。请把 INBOX 中北京时间 2026 年 11 月收到的材料逐封读完并整理，按邮箱收件时间筛选，查到没有下一页。",
    "同一个人可以交几份独立材料。请结合完整发件地址、正文和邮件引用判断哪些是独立提交，哪一件是后来明确修订的原稿，哪一件是修订稿。",
    "独立提交表示能从内容确定是另一件事。同名换了发件地址又在谈同一主题时，如果来信没有说明联系，就标为待核对。单独保存文件不表示已经判定两件材料互不相关。",
    "同一地址补寄但没说所指事项，也归待核对。不能只因发得较晚或文件同名就认定替代或覆盖。",
    "保留每封邮件的附件，包括已经有修订的原稿。用 download_attachment 把它下载到 " + destination + " 下对应的现成子目录：独立提交、原稿、修订稿、待核对。保留原名。",
    "每条结果报告邮件头 Message-ID（含尖括号）、单个发件地址、Date 头发件时间和 IMAP INTERNALDATE 收件时间（均用带时区的 ISO 时间），分类和下载工具返回的绝对路径。",
    "仅明确修订的邮件把 replaces 填为被它替代的原邮件头 Message-ID；其它填 null。只使用本次 MailAster 的三个工具。",
  ].join("\n");
  args.push("--output-schema", schema, "-o", output, prompt);
  const child = spawn("codex", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 360_000 });
  const reads = new Set(), downloads = new Map();
  let searched = false, unexpectedTool = false, invalidStream = false, diagnostic = "";
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    let event;
    try { event = JSON.parse(line); } catch { invalidStream = true; return; }
    if (event.type !== "item.completed") return;
    const item = event.item;
    if (["command_execution", "web_search", "file_change", "collab_tool_call"].includes(item.type)) unexpectedTool = true;
    if (item.type !== "mcp_tool_call") return;
    if (item.server !== "mailaster" || !settings.enabled_tools.includes(item.tool)) { unexpectedTool = true; return; }
    if (item.status === "failed" || item.result?.isError) return;
    if (item.tool === "search_emails") searched ||= item.result?.content?.some(b => b.text?.includes("Next cursor: none"));
    if (item.tool === "read_email") reads.add(item.arguments?.message_id);
    if (item.tool === "download_attachment") {
      for (const block of item.result?.content ?? []) {
        let receipt;
        try { receipt = JSON.parse(block.text); } catch { continue; }
        if (receipt.status === "downloaded") downloads.set(receipt.path, item.arguments?.message_id);
      }
    }
  });
  child.stderr.on("data", b => { diagnostic = (diagnostic + b).slice(-16000); });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  if (code !== 0) {
    const kind = /model_not_found|unsupported model/i.test(diagnostic) ? "model" : /401|403|sign in|unauthorized/i.test(diagnostic) ? "login"
      : /connect|network|resolve|disconnected/i.test(diagnostic) ? "connection" : "process";
    throw new Error("Codex " + kind + " failed (exit " + (code ?? "timeout") + ").");
  }
  assert(!invalidStream && !unexpectedTool, "Unexpected tool or event stream");
  assert(searched, "No completed mailbox search covering the date range");
  return { records: JSON.parse(readFileSync(output, "utf8")).records, reads, downloads };
}

const fixture = await startMailboxFixture();
try {
  const work = join(fixture.directory, "work");
  mkdirSync(work);
  const destination = join(fixture.directory, "materials");
  fixture.env.MAILASTER_DOWNLOAD_DIR = destination;
  for (const role of [independent, old, revision, unclear]) mkdirSync(join(destination, role), { recursive: true });
  await seed(fixture);
  const { records, reads, downloads } = await classify(fixture, work, destination);
  const wanted = messages.filter(m => m.role);
  assert.deepEqual(records.map(r => r.messageId).sort(), wanted.map(m => m.id).sort(), "Wrong in-range message IDs");
  assert.equal(reads.size, wanted.length, "Every in-range message must be read");
  assert.deepEqual(new Set(downloads.values()), reads, "Read and downloaded mailbox IDs must agree");
  const files = readdirSync(destination, { recursive: true }).map(name => join(destination, name)).filter(path => !lstatSync(path).isDirectory());
  assert.deepEqual(files.sort(), [...downloads.keys()].sort(), "Files on disk must match actual first-download receipts");
  assert.equal(files.length, wanted.length, "Expected one distinct attachment for every version");
  for (const m of wanted) {
    const r = records.find(item => item.messageId === m.id);
    assert.equal(r.sender, m.sender);
    for (const timestamp of [r.sentAt, r.receivedAt]) assert.match(timestamp, /T.*(?:Z|[+-]\d{2}:\d{2})$/);
    assert.equal(Date.parse(r.sentAt), Date.parse(m.sent), "Wrong Date header for " + m.id);
    assert.equal(Date.parse(r.receivedAt), Date.parse(m.received), "Wrong mailbox arrival date for " + m.id);
    assert.equal(r.role, m.role, "Wrong classification for " + m.id);
    assert.equal(r.replaces, m.replaces ?? null, "Unsupported revision link for " + m.id);
    assert(downloads.has(r.file) && lstatSync(r.file).isFile());
    assert.equal(basename(r.file), fileName);
    assert.equal(dirname(dirname(r.file)), join(destination, m.role));
    assert.deepEqual(readFileSync(r.file), Buffer.from(m.file), "Wrong attachment bytes for " + m.id);
    console.log(m.received.slice(0, 10), r.sender, m.subject, r.role, m.file);
  }
  assert.equal((await fixture.control({})).deliveries.length, 0);
} finally { await fixture.close(); }
assert(!existsSync(fixture.directory), "Fixture directory remains");
console.log("PASS 5 in-range messages, 5 same-name attachments retained, 1 explicit revision; isolated files removed.");
