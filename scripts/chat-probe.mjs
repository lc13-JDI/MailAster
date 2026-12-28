// Synthetic stdio fixture. No account, mail, network or delivery code.
import { reviewHtml, reviewTiming } from "../dist/review-ui.js";
import { validateChoice } from "./probe-choice.mjs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const uri = "ui://mailaster/probe-v4.html";
const resource = { uri, name: "MailAster 预览", mimeType: "text/html;profile=mcp-app" };
const addresses = Array.from({ length: 36 }, (_, i) => "student" + (i + 1) + "@example.com").join("\n");
const body = "同学们好！\n\n请在周五前提交。\n谢谢大家！";
const quote =
  Array.from({ length: 50 }, (_, i) => "第 " + (i + 1) + " 行　这是用于核对长文与换行的合成通知。").join("\n") +
  "\n原文结束";
const summary = "演示账号 · demo@example.com\n分别投递 36 封 · 无抄送或密送\n主题　课程通知\n附件　说明.txt（36 字节）";
const page = reviewHtml("probe");
const attrs = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const empty = { type: "object", properties: {}, additionalProperties: false };
const tools = [
  {
    name: "preview_card",
    description: "Show a synthetic editable email widget. Call once per turn, then stop. No mail sent.",
    inputSchema: empty,
    _meta: { ui: { resourceUri: uri }, "openai/outputTemplate": uri },
  },
  {
    name: "preview_form",
    description: "Open a synthetic elicitation. No mail sent.",
    inputSchema: { ...empty, properties: { extended: { type: "boolean" } } },
  },
  {
    name: "probe_result",
    description: "Widget-only synthetic echo.",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string" },
        edits: { type: "array", items: { type: "object" }, maxItems: 36 },
        action: { enum: ["dispatch", "send_one", "renew", "cancel"] },
      },
      required: ["token", "action"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] }, "openai/visibility": "private", "openai/widgetAccessible": true },
  },
].map((t) => ({ ...t, annotations: attrs }));
const pending = new Map();
const tokens = new Map();
function issue(remaining) {
  const token = randomUUID();
  tokens.set(token, remaining);
  setTimeout(() => tokens.delete(token), reviewTiming.recoveryWindow).unref();
  return { token, expires: Date.now() + reviewTiming.lifetime };
}
const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const message = (text, meta = {}) => ({
  content: [{ type: "text", text }],
  structuredContent: meta.review ? { mode: "simulation", count: 36, version: 4 } : { receipt: text },
  _meta: meta,
});
function report(action, edited = "") {
  return message(
    action === "ok"
      ? "模拟提交 · " +
          (edited === body ? "未修改" : edited === body.replace("周五", "周四") ? "修改正确" : "已修改") +
          " · " +
          edited.split("\n").length +
          " 行 · 空行 " +
          edited.includes("\n\n") +
          " · 零投递"
      : "已取消 · 零投递",
  );
}
let capabilities;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params: p, result } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => send({ id, result });
  if (!method) {
    if (pending.has(id)) {
      const edited = validateChoice(result, id);
      const ok = edited !== undefined;
      send({ id: pending.get(id), result: report(ok ? "ok" : "cancel", edited) });
      pending.delete(id);
    }
  } else if (method === "initialize") {
    capabilities = p.capabilities;
    reply({
      protocolVersion: p.protocolVersion,
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "mailaster-probe", version: "4" },
    });
  } else if (method === "tools/list") reply({ tools });
  else if (method === "resources/list") reply({ resources: [resource] });
  else if (method === "resources/templates/list") reply({ resourceTemplates: [] });
  else if (method === "resources/read" && p.uri === uri) reply({ contents: [{ ...resource, text: page }] });
  else if (method === "tools/call" && p.name === "preview_card") {
    reply(
      message(
        "仅演示 · 无投递。客户端能力 " +
          JSON.stringify(capabilities?.elicitation) +
          " / " +
          Object.keys(capabilities?.extensions || {}).join(","),
        {
          review: {
            ...issue(36),
            id: randomUUID().slice(0, 8),
            account: "模拟测试 4 · 不会寄出",
            from: "demo@example.com",
            individual: true,
            pages: addresses.split("\n").map((address, i) => ({
              id: String(i),
              to: [address],
              cc: [],
              bcc: [],
              body,
              subject: "课程通知",
              files: [{ ref: 0, group: 0, name: "说明.txt", size: 36, original: true }],
            })),
            quote,
          },
        },
      ),
    );
  } else if (method === "tools/call" && p.name === "probe_result") {
    const a = p.arguments ?? {};
    const remaining = tokens.get(a.token);
    const valid = tokens.delete(a.token);
    const dispatch = ["dispatch", "send_one"].includes(a.action) && typeof a.edits?.[0]?.body === "string";
    const outcome = !valid
      ? message("已失效")
      : a.action === "renew"
        ? message("模拟核验 · 零投递")
        : dispatch
          ? report("ok", a.edits[0].body)
          : report("cancel");
    if (valid && a.action === "renew") outcome._meta.next = issue(remaining);
    if (valid && dispatch && a.action === "send_one" && remaining > 1)
      outcome._meta.next = issue(remaining - 1);
    // Optional local test evidence. Only fixed labels and aggregate counts,
    // never the component token, host arguments or the user's actual edits.
    const dir = process.env.MAILASTER_PROBE_REPORT_DIR;
    if (dir) {
      try {
        const summary = {
          version: 4,
          receipt: outcome.structuredContent.receipt,
          ui: !!capabilities?.extensions?.["io.modelcontextprotocol/ui"],
        };
        writeFileSync(join(dir, "simulation-" + randomUUID() + ".json"), JSON.stringify(summary), {
          flag: "wx",
          mode: 0o600,
        });
      } catch {
        /* A diagnostic failure must not suppress the on-screen result. */
      }
    }
    reply(outcome);
  } else if (method === "tools/call" && p.name === "preview_form") {
    const k = randomUUID();
    pending.set(k, id);
    send({
      id: k,
      method: "elicitation/create",
      params: {
        mode: p.arguments?.extended ? "openai/form" : "form",
        message: "仅模拟，不发信。\n" + summary + "\n" + addresses + "\n" + quote,
        requestedSchema: {
          type: "object",
          properties: {
            body: { type: "string", title: "模拟正文（可编辑）", default: body },
            decision: {
              type: "string",
              title: "模拟操作",
              oneOf: [
                { const: "cancel", title: "取消" },
                { const: "simulate-" + k, title: "模拟全部发送（36 封）" },
              ],
            },
          },
          required: ["body", "decision"],
        },
      },
    });
  } else send({ id, error: { code: -32601, message: "Unsupported" } });
}
