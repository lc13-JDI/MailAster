import { dispatch } from "./review-fixture.js";
import { it, expect, vi, afterEach } from "vitest";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { runInNewContext } from "node:vm";
import { reviewHtml } from "../src/review-ui.js";
import { mkdtempSync, rmSync } from "node:fs";
import { CardSession, cardHtml } from "../src/card.js";
import type { PendingSend } from "../src/pending.js";
const item = {
  account: "demo",
  id: "01234567",
  to: ["reader@example.com"],
  from: "sender@example.com",
  cc: [],
  bcc: [],
  attachments: [],
  body: "你好\n\n正文",
  subject: "<script>alert(1)</script>",
} as unknown as PendingSend;
let root: string;
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});
it("keeps the review capability out of visible content and consumes it once", async () => {
  root = mkdtempSync("临时文件_审阅卡片_");
  vi.stubEnv("MAILASTER_CONFIG_DIR", root);
  const session = new CardSession(() => true, 0);
  const open = vi.spyOn(session.reviews, "open").mockResolvedValue({ content: [{ type: "text", text: "done" }] });
  const signal = new AbortController().signal;
  const result = await session.open([item], vi.fn(), signal);
  const token = result._meta?.review.token;
  expect(token).toBeTruthy();
  expect(JSON.stringify(result.content)).not.toContain(token);
  expect(result).toMatchObject({ structuredContent: { status: "awaiting-human", reviewId: item.id, count: 1 } });
  expect(JSON.stringify((result as any).structuredContent)).not.toMatch(/token|@|script|正文/);
  expect(cardHtml).not.toContain(item.subject);
  const send = dispatch(result._meta!.review, "周四");
  for (const bad of [{ ...send, token: item.id }, { approved: true }, { ...send, to: ["other@example.com"] }])
    expect((await session.resolve(bad, signal)).isError).toBe(true);
  expect(open).not.toHaveBeenCalled();
  await Promise.all([session.resolve(send, signal), session.resolve(send, signal)]);
  expect(open).toHaveBeenCalledTimes(1);
  expect((await new CardSession(() => true).resolve(send, signal)).isError).toBe(true);
});

// Exercise the actual inline JavaScript without any real mail or simulated decisions.
function startProbe(observe = false) {
  const listeners = new Map<string, (event: any) => void>();
  const posts: any[] = [];
  const elements: any[] = [];
  // postMessage preserves an own property with an undefined value.
  // JSON.stringify would silently drop it and mask malformed notifications.
  const parent = { postMessage: (m: unknown) => posts.push(structuredClone(m)) };
  const status = { textContent: "" };
  const append = () => {};
  const document = {
    body: { scrollHeight: 510 },
    getElementById: (id: string) =>
      id === "status"
        ? status
        : {
            append,
            replaceChildren() {
              elements.length = 0;
            },
            querySelectorAll() {
              return elements;
            },
          },
    createElement(tag: string) {
      const el = { tag, append, setAttribute() {} };
      elements.push(el);
      return el;
    },
  };
  const window = { addEventListener: (name: string, cb: (event: any) => void) => listeners.set(name, cb) };
  const timers: Array<() => void> = [];
  let resize = () => {};
  runInNewContext(reviewHtml("probe").split("<script>")[1].split("</script>")[0], {
    window,
    parent,
    navigator: { userActivation: { isActive: true } },
    document,
    ...window,
    ResizeObserver: observe
      ? class {
          constructor(cb: () => void) {
            resize = cb;
          }
          observe() {}
        }
      : undefined,
    setInterval() {},
    clearInterval() {},
    setTimeout(cb: () => void) {
      timers.push(cb);
    },
    clearTimeout() {},
  });
  return {
    posts,
    status,
    timers,
    elements,
    resize,
    emit: (name: string, payload: object) => listeners.get(name)?.({ source: parent, ...payload }),
  };
}
it("passes the MCP transport schema for initialization and resize after structured cloning", () => {
  const view = startProbe(true);
  view.resize();
  expect(view.posts).toHaveLength(1);
  view.emit("message", { data: { jsonrpc: "2.0", id: 1, result: {} } });
  view.resize();
  expect(view.posts.map((m) => m.method)).toEqual([
    "ui/initialize",
    "ui/notifications/initialized",
    "ui/notifications/size-changed",
  ]);
  for (const message of view.posts) expect(JSONRPCMessageSchema.safeParse(message).success).toBe(true);
  for (const notification of view.posts.slice(1)) {
    expect(JSONRPCMessageSchema.safeParse({ ...notification, id: undefined }).success).toBe(false);
  }
});
it("initializes without ResizeObserver and reports missing private data instead of waiting forever", () => {
  const view = startProbe();
  expect(view.posts[0].method).toBe("ui/initialize");
  view.emit("message", { data: { id: 1, result: {} } });
  expect(view.posts[1].method).toBe("ui/notifications/initialized");
  expect(view.posts[1]).not.toHaveProperty("id");
  view.timers[0]();
  expect(view.status.textContent).toContain("未收到审阅内容");
  expect(view.elements).toHaveLength(0);
});
it.each(["standard", "mcp_tool_result", "call_tool_result"])("renders only a private review using %s", (bridge) => {
  const view = startProbe();
  const review = {
    ...item,
    title: "模拟提交",
    token: "synthetic",
    pages: [{ ...item, files: [] }],
    expires: Date.now() + 300000,
  };
  const result = { _meta: { review } };
  view.emit("message", { data: { method: "ui/notifications/tool-result", params: { structuredContent: { review } } } });
  expect(view.elements).toHaveLength(0);
  if (bridge === "standard") view.emit("message", { data: { method: "ui/notifications/tool-result", params: result } });
  else view.emit("openai:set_globals", { detail: { globals: { toolResponseMetadata: { [bridge]: result } } } });
  expect(view.elements.filter((el) => el.tag === "textarea").map((el) => el.value)).toEqual([item.body]);
  expect(view.posts.some((p) => p.method === "tools/call")).toBe(false);
});

it("pages through drafts and handles a structured-only single receipt before sending the remainder", () => {
  const view = startProbe();
  const pages = ["alpha", "beta", "gamma"].map((id, i) => ({
    id,
    continuation: "after-" + id,
    to: [id + "@example.com"],
    cc: [],
    bcc: [],
    body: "正文" + i,
    subject: "主题" + i,
    files: [{ name: "通知.txt", size: 9, ref: 0, group: i }],
  }));
  const review = { ...item, token: "private", pages, individual: true, expires: Date.now() + 300000 };
  const receive = (data: any) => view.emit("message", { data });
  receive({ method: "ui/notifications/tool-result", params: { _meta: { review } } });
  const element = (label: string) => view.elements.find((el) => el.textContent === label);
  const click = (name: string, trusted = true) => element(name).onclick({ isTrusted: trusted });
  click("逐封审阅 ›");
  click("下一封 ›");
  for (const [tag, value] of [
    ["input", "新标题"],
    ["textarea", "修改后\n\n第二封"],
  ]) {
    const field = view.elements.find((el) => el.tag === tag);
    field.value = value;
    field.oninput();
  }
  click("移除");
  click("‹ 上一封");
  expect(view.elements.find((el) => el.tag === "input").value).toBe("主题0");
  click("下一封 ›");
  expect(view.elements.find((el) => el.tag === "input").value).toBe("新标题");
  click("模拟发送本封", false);
  const calls = () => view.posts.filter((m) => m.method === "tools/call");
  expect(calls()).toHaveLength(0);
  click("模拟发送本封");
  expect(calls()[0].params.arguments).toEqual({
    token: "private",
    action: "send_one",
    edits: [{ id: "beta", subject: "新标题", body: "修改后\n\n第二封", files: [] }],
  });
  receive({
    id: calls()[0].id,
    result: { structuredContent: { receipt: "2. beta SMTP accepted", resumeUntil: Date.now() + 300000 } },
  });
  expect(view.elements.find((el) => el.tag === "input").value).toBe("主题2");
  click("返回总览 (2 封)");
  click("模拟发送剩余 2 封");
  const rest = calls()[1].params.arguments;
  expect(rest.token).toBe("after-beta");
  expect(rest.edits.map((p: any) => p.id)).toEqual(["alpha", "gamma"]);
  expect(rest.edits.map((p: any) => p.files)).toEqual([[0], [0]]);
});
