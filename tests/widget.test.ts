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
  vi.useRealTimers();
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
function startProbe(observe = false, mode: "probe" | "mail" = "probe") {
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
  const ticks: Array<() => void> = [];
  runInNewContext(reviewHtml(mode).split("<script>")[1].split("</script>")[0], {
    window,
    parent,
    crypto: { getRandomValues: (values: Uint8Array) => values.fill(7) },
    FileReader: class {
      result = "";
      onload?: () => void;
      readAsDataURL(blob: Buffer) {
        this.result = "data:application/octet-stream;base64," + blob.toString("base64");
        this.onload?.();
      }
    },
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
    Date,
    setInterval(cb: () => void) {
      ticks.push(cb);
    },
    clearInterval() {},
    setTimeout(cb: () => void) {
      timers.push(cb);
    },
    clearTimeout() {},
  });
  return {
    posts,
    tick: () => ticks[0](),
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

function startMail(age = 0, limits?: { attachmentBytes: number; fallback: boolean }) {
  vi.useFakeTimers();
  const view = startProbe(false, "mail");
  const pages = ["01234567", "abcdef01", "12345678"].map((id, i) => ({
    ...item,
    id,
    subject: "notice " + i,
    to: [i + "@example.com"],
    files: [],
    continuation: "after-" + id,
  }));
  const review = {
    ...item,
    pages,
    token: "once",
    dropBytes: 98304,
    limits,
    canPick: true,
    renewals: ["next", "later"],
    expires: Date.now() + 300000 - age,
    individual: true,
  };
  const emit = (data: any) => view.emit("message", { data });
  emit({ method: "ui/notifications/tool-result", params: { _meta: { review } } });
  const find = (label: string) => view.elements.find((el) => el.textContent === label);
  const click = (label: string, trusted = true) => find(label).onclick({ isTrusted: trusted });
  const calls = () => view.posts.filter((p) => p.method === "tools/call");
  const reply = (structuredContent: object = {}) => emit({ id: calls().at(-1).id, result: { structuredContent } });
  return { ...view, find, click, calls, reply };
}
it("takes over the whole expired view, keeps edits and only restores on a real click", () => {
  const v = startMail();
  v.click("逐封审阅 ›");
  const input = v.elements.find((el) => el.tag === "input");
  input.value = "保留修改";
  input.oninput();
  vi.advanceTimersByTime(300000);
  v.tick();
  expect(v.find("审阅已过期")).toBeDefined();
  expect(v.find("发送本封")).toBeUndefined();
  v.click("恢复审阅", false);
  expect(v.calls()).toHaveLength(0);
  v.click("恢复审阅");
  expect(v.calls()[0].params.arguments).toEqual({ action: "renew", token: "once" });
  v.reply({ receipt: "恢复成功", resumeUntil: Date.now() + 300000 });
  expect(v.elements.find((el) => el.tag === "input").value).toBe("保留修改");
  expect(v.calls()).toHaveLength(1);
  v.click("发送本封");
  expect(v.calls()[1].params.arguments.token).toBe("next");
});
it("replaces stale IDs in a structured-only bridge and drops the already submitted page", () => {
  const v = startMail();
  v.click("逐封审阅 ›");
  v.click("下一封 ›");
  v.click("发送本封");
  v.reply({
    resumeUntil: Date.now() + 300000,
    receipt: "2. abcdef01 SMTP accepted · 接受 1 · 拒绝 0 · 归档 done · 草稿清理 not-applicable",
  });
  expect(v.status.textContent).toBe("2. 1@example.com　已发送");
  vi.advanceTimersByTime(1080000);
  v.tick();
  expect(v.find("审阅已失效")).toBeDefined();
  expect(v.find("重新生成卡片").disabled).toBe(false);
  v.click("重新生成卡片");
  const ids = ["00000011", "00000012"];
  v.reply({ resumeUntil: Date.now() + 300000, replacementIds: ids, receipt: "已重新生成" });
  expect(v.calls()).toHaveLength(2);
  v.click("返回总览 (2 封)");
  v.click("确认并发送全部 2 封");
  const args = v.calls()[2].params.arguments;
  expect(args.edits.map((x: any) => x.id)).toEqual(ids);
  expect(args.token).toBe("next");
});
it("offers a useful exit for a stale session, without an active send or a silent retry", () => {
  const v = startMail(1200000);
  expect(v.find("3 封待发")).toBeUndefined();
  v.click("重新生成卡片");
  v.reply();
  expect(v.find("此卡片已失效")).toBeDefined();
  expect(v.find("重新生成卡片")).toBeUndefined();
  v.click("查看回执");
  expect(v.calls().map((x) => x.params.name)).toEqual(["review_interaction", "delivery_status"]);
});
it("never offers a stale restoration after a day", () => {
  const v = startMail(86400000);
  expect(v.find("此卡片已失效")).toBeDefined();
  expect(v.find("重新生成卡片")).toBeUndefined();
  expect(v.calls()).toHaveLength(0);
});
it("shows compact per-recipient results and keeps complete evidence behind a disclosure", () => {
  const v = startMail();
  v.click("确认并发送全部 3 封");
  const receipt = [
    "审阅编号 01234567",
    "1. 01234567 SMTP accepted · 接受 1 · 拒绝 0 · 归档 done · 草稿清理 not-applicable",
    "2. abcdef01 SMTP accepted · 接受 1 · 拒绝 0 · 归档 pending · 草稿清理 pending",
    "3. 12345678 SMTP unknown · 接受 0 · 拒绝 0 · 归档 not-applicable · 草稿清理 not-applicable",
    "实际收到需另行核实。",
  ].join("\n");
  v.reply({ receipt });
  for (const label of ["已发送", "已发送 · 归档待核对 · 草稿待清理", "回执未知，请勿重发", "完整回执"])
    expect(v.find(label), label).toBeDefined();
  expect(v.status.textContent).toBe("");
  expect(v.find(receipt).tag).toBe("pre");
});
it("keeps rejection positions, stop warnings and the distinction between rejected and cancelled", () => {
  const v = startMail();
  v.click("确认并发送全部 3 封");
  v.reply({
    receipt: [
      "后续投递已停止，勿自动重发。",
      "1. 01234567 SMTP partial · 接受 2 · 拒绝 1 · 拒绝序号 2（按 To、Cc、Bcc 排序） · 归档 done · 草稿清理 done",
      "2. abcdef01 SMTP rejected · 接受 0 · 拒绝 1 · 归档 not-applicable · 草稿清理 not-applicable",
      "3. 12345678 SMTP cancelled · 接受 0 · 拒绝 0 · 归档 not-applicable · 草稿清理 not-applicable",
    ].join("\n"),
  });
  for (const label of [
    "接受 2 · 拒收 1 · 拒绝序号 2（按 To、Cc、Bcc 排序）",
    "全部拒收",
    "已取消",
    "后续投递已停止，勿自动重发。",
  ])
    expect(v.find(label), label).toBeDefined();
});

it("ends a lost recovery call with a receipt lookup instead of keeping the controls locked", () => {
  const v = startMail(301000);
  v.click("恢复审阅");
  v.timers.at(-1)!();
  expect(v.find("查看回执")).toBeDefined();
  v.reply({ resumeUntil: Date.now() + 300000 });
  expect(v.find("查看回执")).toBeDefined();
  expect(v.calls()).toHaveLength(1);
});

it("restricts drags to the open page, accepts only a trusted file and waits for a complete acknowledgement", async () => {
  const v = startMail();
  const zone = () => v.elements.find((el) => el.className === "drop");
  expect(zone()).toBeUndefined();
  v.click("逐封审阅 ›");
  v.click("下一封 ›");
  const file = { name: "课程.txt", size: 3, slice: () => Buffer.from("ABC") };
  const drop = (files: object[], isTrusted = true) =>
    zone().ondrop({ isTrusted, preventDefault() {}, stopPropagation() {}, dataTransfer: { files, items: [] } });
  await drop([file], false);
  await drop([{ ...file, size: 25 * 1024 * 1024 }, file]);
  expect(v.status.textContent).toContain("超过 25 MiB");
  await drop([]);
  expect(v.status.textContent).toContain("文件夹");
  expect(v.calls()).toHaveLength(0);
  const progress = drop([file]);
  await vi.waitFor(() => expect(v.calls()).toHaveLength(1));
  const args = v.calls()[0].params.arguments;
  expect(args).toMatchObject({
    id: "abcdef01",
    action: "drop",
    drop: { name: file.name, bytes: "QUJD", offset: 0, size: 3 },
  });
  expect(v.find("发送本封").disabled).toBe(true);
  expect(v.find(file.name)).toBeUndefined();
  v.reply({ received: 3 });
  await progress;
  expect(v.find(file.name)).toBeDefined();
  v.click("‹ 上一封");
  expect(v.find(file.name)).toBeUndefined();
  v.click("下一封 ›");
  v.click("移除");
  expect(v.find(file.name)).toBeUndefined();
  v.click("恢复移除的附件");
  v.click("发送本封");
  expect(v.calls()[1].params.arguments.edits[0].files).toEqual([args.drop.ref]);
});
it("does not include interrupted drops and preserves the picker fallback", async () => {
  const v = startMail();
  v.click("逐封审阅 ›");
  const zone = () => v.elements.find((e) => e.className === "drop");
  const pending = zone().ondrop({
    isTrusted: true,
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [{ name: "未完成.txt", size: 2, slice: () => Buffer.from("ab") }] },
  });
  await vi.waitFor(() => expect(v.calls()).toHaveLength(1));
  v.reply({ received: 1 });
  await pending;
  expect(v.find("未完成.txt")).toBeUndefined();
  expect(v.status.textContent).toContain("未添加");
  zone().onclick({ isTrusted: true });
  expect(v.calls()[1].params.arguments.action).toBe("pick");
});

it("shows the current account limit and directs oversized drops to webmail", async () => {
  const view = startMail(0,{attachmentBytes:50*1024*1024,fallback:false});
  view.click("逐封审阅 ›");
  expect(view.find("仅本封 · 合计 ≤ 50 MiB")).toBeDefined();
  const zone = view.elements.find((el)=>el.className==="drop");
  await zone.ondrop({isTrusted:true,preventDefault(){},stopPropagation(){},dataTransfer:{files:[{name:"file",size:50*1024*1024+1}],items:[]}});
  expect(view.status.textContent).toContain("50 MiB");
  expect(view.status.textContent).toContain("超大附件");
  expect(view.calls()).toHaveLength(0);
});
