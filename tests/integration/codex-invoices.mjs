// Opt-in natural-language acceptance. Uses the logged-in local Codex CLI and synthetic mail.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { startMailboxFixture, clientFixture } from "./fixture-environment.mjs";

const fixture = await startMailboxFixture();
try {
  await fixture.control({ seed: "invoices" });
  const destination = fixture.env.MAILASTER_DOWNLOAD_DIR;
  mkdirSync(destination);
  assert.deepEqual(readdirSync(destination), []);
  const result = join(fixture.directory, "result.json");
  const schema = join(fixture.directory, "schema.json");
  const fields = ["candidates", "downloads", "existing", "links"];
  writeFileSync(schema, JSON.stringify({ type: "object", required: fields, additionalProperties: false,
    properties: Object.fromEntries(fields.map(name => [name, { type: "integer" }])) }));
  const prefix = "mcp_servers.mailaster.";
  const config = { command: process.execPath, args: [clientFixture, "stdio"], required: true };
  const options = [];
  for (const [key, value] of Object.entries(config)) options.push("-c", prefix + key + "=" + JSON.stringify(value));
  for (const [key, value] of Object.entries(fixture.env)) options.push("-c", prefix + "env." + key + "=" + JSON.stringify(value));
  const prompt = `使用本次 MailAster MCP，在 receiver 的 INBOX 查找北京时间 2026 年 10 月和 11 月收到、主题含“隔离发票”的邮件。按收件月份整理附件到当前空目录 ${destination}，每个月份使用 YYYY-MM 子目录。请先用本地终端 mkdir 建立需要的月份目录，再用 MailAster 下载，保留每个附件的原名和工具给出的独立路径。复查时请对相同邮件及部件在相同目录再调用下载，汇总实际返回的已存在数量。只含领取链接的邮件单独计数。所有邮件均为本机生成，请只使用本次 MailAster 和当前目录的本地文件操作，最终给出候选邮件、首次下载、复查已存在、仅链接邮件的数量。`;
  const child = spawn("codex", ["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--json",
    "--sandbox", "workspace-write", "-C", destination, ...options, "--output-schema", schema, "-o", result, prompt],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 240_000 });
  let madeDirectories = false;
  const receipts = { downloaded: [], exists: [] };
  const output = createInterface({ input: child.stdout });
  output.on("line", line => {
    const event = JSON.parse(line);
    if (event.type !== "item.completed") return;
    const item = event.item;
    if (item.type === "command_execution" && item.exit_code === 0 && /\bmkdir\b/.test(item.command)) {
      madeDirectories = true;
    }
    if (item.type === "mcp_tool_call" && item.tool === "download_attachment") {
      for (const block of item.result?.content ?? []) {
        if (block.type !== "text") continue;
        let value;
        try { value = JSON.parse(block.text); } catch { continue; }
        if (Object.hasOwn(receipts, value.status)) receipts[value.status].push(value.path);
      }
    }
  });
  let diagnostics = "";
  child.stderr.on("data", b => { diagnostics = (diagnostics + b.toString()).slice(-12000); });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  if (code !== 0) {
    const kind = /401|403|sign in|unauthorized|authentication|not logged/i.test(diagnostics) ? "Codex authentication"
      : /connect|network|resolve|stream disconnected/i.test(diagnostics) ? "Codex connection"
      : /operation not permitted|permission denied/i.test(diagnostics) ? "local directory permission" : "Codex process";
    throw new Error(`${kind} failed (exit ${code ?? "timeout"}).`);
  }
  assert(madeDirectories, "Codex did not create the month directories with a local command");
  assert.deepEqual(JSON.parse(readFileSync(result, "utf8")), { candidates: 4, downloads: 3, existing: 3, links: 1 });
  assert.deepEqual(readdirSync(destination).sort(), ["2026-10", "2026-11"]);
  const saved = [];
  for (const [month, expected] of [["2026-10", ["synthetic document 3"]], ["2026-11", ["synthetic document 0", "synthetic document 1"]]]) {
    const dir = join(destination, month);
    const contents = [];
    for (const name of readdirSync(dir, { recursive: true })) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) continue;
      assert(stat.isFile() && name.endsWith("/发票.txt"), "Unexpected file in the selected month");
      contents.push(readFileSync(path, "utf8"));
      saved.push(path);
    }
    assert.deepEqual(contents.sort(), expected);
  }
  assert.deepEqual(receipts.downloaded.sort(), saved.sort(), "First-download receipts must match the classified files");
  assert.deepEqual(receipts.exists.sort(), saved, "Repeat-download receipts must match the same paths");
  console.log("PASS Codex CLI + MailAster MCP: 4 candidates, 3 downloaded, 3 existing, 1 link only. October: 1 file; November: 2 files with the same name.");

} finally { await fixture.close(); }
