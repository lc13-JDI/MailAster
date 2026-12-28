import { dispatch, pageEdits } from "./review-fixture.js";
import { vi, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createToolSession } from "../src/product-tools.js";
import { ChatReviews, desktopHost, report } from "../src/chat-review.js";
import { CardSession } from "../src/card.js";
import { clearSendLimit } from "../src/tools/write.js";
import type { PreparedDelivery } from "../src/providers/delivery.js";
import type { MailProvider } from "../src/providers/interface.js";
import "../src/tools/actions.js";
let root: string;
const account = "test",
  to = ["first@example.com", "second@example.com", "third@example.com"];
const args = { account, to, subject: "合成", body: "周五\n\n请确认", confirm_new_recipient: true };
const submit = vi.fn(async (wire: PreparedDelivery) => ({
  status: "accepted",
  accepted: wire.envelope.to,
  rejected: [],
}));
const session = () => createToolSession(async () => ({ submitPrepared: submit }) as unknown as MailProvider);
const save = (preset = "fudan") =>
  writeFileSync(
    join(root, "accounts.json"),
    JSON.stringify({
      accounts: {
        test: {
          provider: "imap",
          preset,
          email: "sender@example.com",
          accountId: "original",
          host: "localhost",
          port: 993,
          smtpHost: "localhost",
          smtpPort: 465,
        },
      },
    }),
  );
beforeEach(() => {
  root = mkdtempSync("临时文件_投递_");
  vi.stubEnv("MAILASTER_CONFIG_DIR", root);
  vi.stubEnv("MAILASTER_LOG_DIR", root);
  clearSendLimit(account);
  submit.mockClear();
  save();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("presents a batch in one card and tells the host to end the turn there", async () => {
  const cards = new CardSession(() => true, 0);
  try {
    const result = await session().call("send_email", args, cards);
    expect(result.content[0].text).toContain("本轮只展示这一张卡片");
    expect(result.content[0].text).toContain("请结束本轮");
    expect(submit).not.toHaveBeenCalled();
  } finally {
    cards.close();
  }
});

it.each(["qq", "163", "fudan"])("requires the same card even for self on %s", async (preset) => {
  save(preset);
  expect(desktopHost()).toBe(false);
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", { ...args, to: ["sender@example.com"] }, cards)) as any;
  const { token } = result._meta.review;
  const stop = { token, action: "cancel" };
  const signal = new AbortController().signal;
  expect((await cards.resolve(stop, signal)).content[0].text).toContain("取消");
  expect((await cards.resolve({ ...stop, action: "dispatch", bodies: ["text"] }, signal)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});
it.each(["timeout", "disconnect", "tamper", "list", "attachment", "abort", "close", "settings"])(
  "sends nothing on %s",
  async (reason) => {
    vi.useFakeTimers();
    let live = true;
    const ac = new AbortController(),
      cards = new CardSession(() => live, 0);
    const list = resolve(root, "names.txt");
    const attachment = resolve(root, "notice.txt");
    writeFileSync(list, to.join("\n"));
    writeFileSync(attachment, "abc");
    const data = resolve(root, "data");
    vi.stubEnv("MAILASTER_LOG_DIR", data);
    vi.stubEnv("MAILASTER_CONFIG_DIR", data);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(data);
    writeFileSync(join(data, "accounts.json"), readFileSync(join(root, "accounts.json")));
    const result = (await session().call(
      "send_email",
      { ...args, to: [], recipient_file: list, attachments: [attachment] },
      cards,
      ac.signal,
    )) as any;
    const { id } = result._meta.review;
    if (reason === "timeout") vi.advanceTimersByTime(300001);
    if (reason === "disconnect") live = false;
    if (reason === "abort") ac.abort();
    if (reason === "close") cards.close();
    if (reason === "tamper") writeFileSync(join(data, "pending", id + ".json"), "{}");
    if (reason === "list") writeFileSync(list, to[1]);
    if (reason === "attachment") writeFileSync(attachment, "xyz");
    if (reason === "settings") {
      const file = join(data, "accounts.json");
      const config = JSON.parse(readFileSync(file, "utf8"));
      config.accounts.test.smtpPort = 587;
      writeFileSync(file, JSON.stringify(config));
    }
    await cards.resolve(dispatch(result._meta.review, "已核对"), new AbortController().signal);
    expect(submit).not.toHaveBeenCalled();
    cards.close();
  },
);
it("stops the rest on lost DATA, including after restart", async () => {
  submit.mockRejectedValueOnce(Error("lost DATA"));
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", args, cards)) as any;
  const action = dispatch(result._meta.review, "周四\n\n请确认");
  const signal = new AbortController().signal;
  const receipt = await cards.resolve(action, signal);
  expect(receipt.content[0].text).toContain("SMTP unknown");
  expect(receipt.content[0].text.match(/cancelled/g)).toHaveLength(2);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0].raw.toString()).toContain("周四\r\n\r\n请确认");
  expect((await new CardSession(() => true).resolve(action, signal)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});
it("reports pending mail through the recheck window and cancels abandoned copies", async () => {
  vi.useFakeTimers();
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", args, cards)) as any;
  const { id } = result._meta.review;
  expect(report(id).match(/尚未提交/g)).toHaveLength(3);
  vi.advanceTimersByTime(900001);
  expect(report(id).match(/cancelled/g)).toHaveLength(3);
  expect(submit).not.toHaveBeenCalled();
});
it.each(["before", "during"])("honors a stop from a different session %s delivery", async (stage) => {
  const cards = new CardSession(() => true, 0);
  const other = new CardSession(() => true, 0);
  const result = (await session().call("send_email", args, cards)) as any;
  const { id } = result._meta.review;
  if (stage === "before") other.reviews.stop(id);
  else
    submit.mockImplementationOnce(async (wire) => {
      other.reviews.stop(id);
      return { status: "accepted", accepted: wire.envelope.to, rejected: [] };
    });
  await cards.resolve(dispatch(result._meta.review, "中文"), new AbortController().signal);
  const accepted = stage === "before" ? 0 : 1;
  expect(submit).toHaveBeenCalledTimes(accepted);
  expect(report(id).match(/cancelled/g)).toHaveLength(3 - accepted);
});
it("stops unsent recipients and keeps the in-flight result", async () => {
  let id = "";
  const reviews = new ChatReviews(
    async (items) => {
      id = items[0].id;
      return items.map((i) => i.body);
    },
    () => true,
    0,
  );
  submit.mockImplementationOnce(async (wire) => {
    reviews.stop(id);
    return { status: "accepted", accepted: wire.envelope.to, rejected: [] };
  });
  await session().call("send_email", args, reviews);
  expect(submit).toHaveBeenCalledTimes(1);
});
it("identifies a rejected shared recipient by position without exposing the list in status", async () => {
  submit.mockImplementationOnce(async () => ({ status: "partial", accepted: [to[0], to[2]], rejected: [to[1]] }));
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", { ...args, delivery: "shared" }, cards)) as any;
  const r = await cards.resolve(dispatch(result._meta.review, "中文"), new AbortController().signal);
  expect(r.content[0].text).toContain("SMTP partial");
  expect(r.content[0].text).toContain("拒绝序号 2");
  expect(r.content[0].text).not.toContain("@");
});
it("keeps a rejected recipient distinct, retains the per-person edits and takes the default pause", async () => {
  const edits = ["甲", "乙", "丙"];
  submit.mockImplementationOnce(async (wire) => ({ status: "rejected", accepted: [], rejected: wire.envelope.to }));
  const cards = new CardSession(() => true);
  const result = (await session().call("send_email", { ...args, individual_bodies: edits }, cards)) as any;
  expect(pageEdits(result._meta.review).map((p) => p.body)).toEqual(edits);
  const start = Date.now();
  const r = await cards.resolve(dispatch(result._meta.review, ...edits), new AbortController().signal);
  expect(Date.now() - start).toBeGreaterThanOrEqual(12000);
  expect(r.content[0].text).toContain("SMTP rejected");
  expect(submit).toHaveBeenCalledTimes(3);
  for (const [i, [wire]] of submit.mock.calls.entries()) expect(wire.raw.toString()).toContain(edits[i]);
}, 20000);

it("submits only the reviewed Fudan reply edit with the Chinese sender, original thread and HTML history", async () => {
  const path = join(root, "accounts.json");
  const bindings = JSON.parse(readFileSync(path, "utf8"));
  bindings.accounts.test.displayName = "林小雨";
  writeFileSync(path, JSON.stringify(bindings));
  const id = "<initial@example.net>";
  const source = {
    id: "parent",
    from: "同学 <friend@example.net>",
    to: ["sender@example.com"],
    cc: [],
    bcc: [],
    subject: "讨论",
    date: "2026-03-01T01:10:00Z",
    rfcMessageId: id,
    bodyIsHtml: true,
    body: "<div>中文原信</div><div><br></div><div>末段</div>",
    attachments: [],
  };
  const testSession = createToolSession(
    async () =>
      ({
        type: "imap",
        readMessage: vi.fn().mockResolvedValue(source),
        getReplyHeaders: async () => ({ inReplyTo: id, references: id }),
        submitPrepared: submit,
      }) as unknown as MailProvider,
  );
  const cards = new CardSession(() => true, 0);
  const result = (await testSession.call(
    "reply_email",
    { account, message_id: "parent", body: "换掉这句话" },
    cards,
  )) as any;
  const review = result._meta.review;
  expect(review.from).toBe("林小雨 <sender@example.com>");
  expect(review.quote).toContain("中文原信");
  expect(pageEdits(review).map((p) => p.body)).toEqual(["换掉这句话"]);
  expect(submit).not.toHaveBeenCalled();
  await cards.resolve(dispatch(review, "已编辑 <确认>"), new AbortController().signal);
  expect(submit).toHaveBeenCalledTimes(1);
  const wire = submit.mock.calls[0][0];
  expect(wire.envelope).toEqual({ from: "sender@example.com", to: ["friend@example.net"] });
  const raw = wire.raw.toString();
  expect(raw).toContain("From: =?utf-8?B?" + Buffer.from("林小雨").toString("base64") + "?= <sender@example.com>");
  expect(raw).toContain("To: =?utf-8?B?" + Buffer.from("同学").toString("base64") + "?= <friend@example.net>");
  expect(raw).toContain("In-Reply-To: " + id);
  expect(raw).toContain("References: " + id);
  const parts = raw
    .split("Content-Transfer-Encoding: base64\r\n\r\n")
    .slice(1)
    .map((part) => Buffer.from(part.split("\r\n--")[0], "base64").toString());
  expect(parts).toHaveLength(2);
  expect(parts[0]).toContain("已编辑 <确认>");
  expect(parts[1]).toContain("<div>已编辑 &lt;确认&gt;</div>");
  expect(parts[1]).toContain("<div>中文原信</div><div><br></div><div>末段</div>");
  expect(parts.join("")).not.toContain("换掉这句话");
  cards.close();
});

const separate = {
  account,
  confirm_new_recipient: true,
  messages: to.map((address, i) => ({ to: address, subject: "meeting-" + i, body: "note-" + i })),
};
const signal = new AbortController().signal;
it("sends page two once, then only the two remaining edited envelopes", async () => {
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", separate, cards)) as any;
  const r = result._meta?.review;
  expect(r?.pages, result.content[0].text).toHaveLength(3);
  expect(r.pages.map((p: any) => p.to)).toEqual(to.map((address) => [address]));
  const [a, b, c] = pageEdits(r);
  const first = { token: r.token, action: "send_one", edits: [{ ...b, subject: "changed", body: "changed body" }] };
  for (const p of r.pages) {
    expect((await cards.resolve({ ...first, token: p.continuation }, signal)).isError).toBe(true);
    expect(JSON.stringify([result.content, result.structuredContent])).not.toContain(p.continuation);
  }
  const receipt = (await cards.resolve(first, signal)) as any;
  expect(submit).toHaveBeenCalledTimes(1);
  const next = receipt._meta.next;
  expect(next.token).not.toBe(r.token);
  expect(next.token).toBe(r.pages[1].continuation);
  expect(receipt.resumeUntil).toBe(next.expires);
  expect(JSON.stringify(receipt.content)).not.toContain(next.token);
  expect((await cards.resolve(first, signal)).isError).toBe(true);
  for (const edits of [[a], [a, b], [c, a], [a, a]]) {
    expect((await cards.resolve({ token: next.token, action: "dispatch", edits }, signal)).isError).toBe(true);
  }
  await cards.resolve({ token: next.token, action: "dispatch", edits: [a, c] }, signal);
  expect(submit.mock.calls.map(([wire]) => wire.envelope.to)).toEqual([[to[1]], [to[0]], [to[2]]]);
  expect(submit.mock.calls[0][0].raw.toString()).toContain("changed body");
  expect(report(r.id).match(/SMTP accepted/g)).toHaveLength(3);
  cards.close();
});

it("refuses conflicting, mixed, incomplete and oversized mailings before creating a review", async () => {
  const cards = new CardSession(() => true, 0);
  const tool = session();
  const duplicate = { ...separate.messages[1], to: to[0].toUpperCase() };
  for (const request of [
    { ...separate, messages: [separate.messages[0], duplicate] },
    { ...separate, subject: "ambiguous" },
    { ...separate, messages: [...separate.messages, { to: "last@example.com" }] },
    { ...separate, messages: [{ ...separate.messages[1], cc: to }] },
    { ...separate, messages: Array.from({ length: 101 }, (_, i) => ({ ...duplicate, to: "s" + i + "@example.com" })) },
    { ...separate, messages: [separate.messages[0], { ...separate.messages[2], body: to[0] }] },
    { ...separate, messages: [] },
    { ...separate, confirm_new_recipient: false },
  ]) {
    expect((await tool.call("send_email", request, cards)).isError).toBe(true);
  }
  expect(submit).not.toHaveBeenCalled();
  cards.close();
});

it("checks the entire daily allowance and keeps receive-only accounts out of the new route", async () => {
  const cards = new CardSession(() => true, 0);
  const path = join(root, "accounts.json");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  settings.accounts.test.dailySendLimit = 2;
  writeFileSync(path, JSON.stringify(settings));
  const tool = session();
  expect((await tool.call("send_email", separate, cards)).isError).toBe(true);
  save("fudan-mail");
  expect((await tool.call("send_email", separate, cards)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  cards.close();
});

it("locks after five minutes, rotates on manual recheck and never dispatches during renewal", async () => {
  vi.useFakeTimers();
  const cards = new CardSession(() => true, 0);
  const r = ((await session().call("send_email", separate, cards)) as any)._meta.review;
  vi.advanceTimersByTime(300001);
  expect((await cards.resolve(dispatch(r), signal)).isError).toBe(true);
  const refreshed = (await cards.resolve({ action: "renew", token: r.token }, signal)) as any;
  expect(refreshed._meta.next.token).not.toBe(r.token);
  expect((await cards.resolve(dispatch(r), signal)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  await cards.resolve({ token: refreshed._meta.next.token, action: "cancel" }, signal);
  expect(report(r.id).match(/cancelled/g)).toHaveLength(3);
  cards.close();
});

it.each(["subject", "body", "file", "envelope", "id", "legacy"])(
  "rejects invalid %s for the final page without delivering the first",
  async (kind) => {
    const cards = new CardSession(() => true, 0);
    const r = ((await session().call("send_email", separate, cards)) as any)._meta.review;
    const click = dispatch(r) as any;
    const end = click.edits[2];
    if (kind === "subject") end.subject = "bad\r\nBcc: other@example.com";
    if (kind === "body") end.body = "private " + to[0];
    if (kind === "file") end.files = ["/unknown/file"];
    if (kind === "envelope") end.to = ["other@example.com"];
    if (kind === "id") end.id = click.edits[0].id;
    if (kind === "legacy") {
      delete click.edits;
      click.bodies = ["shared"];
    }
    await cards.resolve(click, signal);
    expect(submit).not.toHaveBeenCalled();
    cards.close();
  },
);

it("keeps a known rejection separate, then cancels the unsent pages", async () => {
  submit.mockImplementationOnce(async (wire) => ({ status: "rejected", accepted: [], rejected: wire.envelope.to }));
  const cards = new CardSession(() => true, 0);
  const r = ((await session().call("send_email", separate, cards)) as any)._meta.review;
  const single = (await cards.resolve({ token: r.token, action: "send_one", edits: [pageEdits(r)[1]] }, signal)) as any;
  await cards.resolve({ token: single._meta.next.token, action: "cancel" }, signal);
  expect(report(r.id)).toContain("SMTP rejected");
  expect(report(r.id).match(/cancelled/g)).toHaveLength(2);
  expect(submit).toHaveBeenCalledTimes(1);
  cards.close();
});

it("stops on an unknown single submission and never issues another action", async () => {
  submit.mockRejectedValueOnce(new Error("timeout"));
  const cards = new CardSession(() => true, 0);
  const r = ((await session().call("send_email", separate, cards)) as any)._meta.review;
  const single = await cards.resolve({ token: r.token, action: "send_one", edits: [pageEdits(r)[2]] }, signal);
  expect(single._meta).toBeUndefined();
  expect(report(r.id)).toContain("SMTP unknown");
  expect(report(r.id).match(/cancelled/g)).toHaveLength(2);
  expect(submit).toHaveBeenCalledTimes(1);
  cards.close();
});

it.each(["qq", "163", "fudan"])("edits only one of two originally identical copies on %s", async (preset) => {
  save(preset);
  const cards = new CardSession(() => true, 0);
  const r = ((await session().call("send_email", { ...args, to: to.slice(0, 2) }, cards)) as any)._meta.review;
  expect(r.pages.map((p: any) => p.to)).toEqual([[to[0]], [to[1]]]);
  const action = dispatch(r);
  action.edits[1].body = "Friday only";
  action.edits[1].subject = "Group B";
  await cards.resolve(action, signal);
  const raw = submit.mock.calls.map(([wire]) => wire.raw.toString());
  expect(raw).toHaveLength(2);
  expect(raw[0]).not.toContain("Friday only");
  expect(raw[1]).toContain("Subject: Group B");
  expect(raw[1]).toContain("Friday only");
  cards.close();
});

it("cancels after 15 minutes, rebuilds only untouched envelopes, and still requires a fresh click", async () => {
  vi.useFakeTimers();
  const cards = new CardSession(() => true, 0);
  const r = ((await session().call("send_email", separate, cards)) as any)._meta.review;
  const [a, b, c] = pageEdits(r);
  const single = (await cards.resolve({ action: "send_one", token: r.token, edits: [b] }, signal)) as any;
  const stale = single._meta.next.token;
  vi.advanceTimersByTime(18 * 60000);
  expect(report(r.id).match(/SMTP cancelled/g)).toHaveLength(2);
  expect((await cards.resolve({ action: "dispatch", token: stale, edits: [a, c] }, signal)).isError).toBe(true);
  const request = { action: "renew", token: stale };
  const fresh = (await cards.resolve(request, signal)) as any;
  expect(fresh.replacementIds).toHaveLength(2);
  expect(fresh.replacementIds.some((id: string) => r.pages.some((p: any) => p.id === id))).toBe(false);
  expect(fresh._meta.next.token).toBe(r.renewals[0]);
  expect(fresh.resumeUntil).toBe(Date.now() + 300000);
  expect((await cards.resolve(request, signal)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
  const edits = [a, c].map((p, i) => ({ ...p, id: fresh.replacementIds[i] }));
  const send = { action: "dispatch", token: fresh._meta.next.token, edits };
  expect((await cards.resolve({ ...send, edits: [a, c] }, signal)).isError).toBe(true);
  await cards.resolve(send, signal);
  expect(submit.mock.calls.map(([w]) => w.envelope.to)).toEqual([[to[1]], [to[0]], [to[2]]]);
  expect(report(r.id).match(/SMTP cancelled/g)).toHaveLength(2);
  expect(report(fresh.replacementIds[0]).match(/SMTP accepted/g)).toHaveLength(2);
  cards.close();
});

it.each(["closed", "cancelled", "stopped", "tampered", "account", "day", "aborted", "receipt"])(
  "does not recreate on %s",
  async (reason) => {
    vi.useFakeTimers();
    const cards = new CardSession(() => true, 0),
      ac = new AbortController();
    const r = ((await session().call("send_email", separate, cards, ac.signal)) as any)._meta.review;
    if (reason === "cancelled") await cards.resolve({ action: "cancel", token: r.token }, signal);
    if (reason === "tampered") writeFileSync(join(root, "pending", r.id + ".json"), "{}");
    vi.advanceTimersByTime(900000);
    if (reason === "stopped") cards.reviews.stop(r.id);
    if (reason === "closed") cards.close();
    if (reason === "account") save("qq");
    if (reason === "day") vi.advanceTimersByTime(86400000);
    if (reason === "aborted") ac.abort();
    if (reason === "receipt") writeFileSync(join(root, "submissions", r.id, "status.json"), '{"status":"unknown"}');
    expect((await cards.resolve({ action: "renew", token: r.token }, signal)).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    cards.close();
  },
);

it("keeps picked files page-scoped through recreation and cannot revive a discarded review", async () => {
  vi.useFakeTimers();
  const file = resolve(root, "picked.txt");
  writeFileSync(file, "hello");
  const cfg = resolve(root, "data");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(cfg);
  vi.stubEnv("MAILASTER_CONFIG_DIR", cfg);
  vi.stubEnv("MAILASTER_LOG_DIR", cfg);
  writeFileSync(join(cfg, "accounts.json"), readFileSync(join(root, "accounts.json")));
  const cards = new CardSession(
    () => true,
    0,
    async () => file,
  );
  const result = (await session().call("send_email", separate, cards)) as any;
  const r = result._meta.review;
  const selection = (await cards.resolve({ token: r.token, action: "pick", id: r.pages[1].id }, signal)) as any;
  const files = [selection._meta.file.ref];
  expect(JSON.stringify([result.content, result.structuredContent])).not.toContain(r.renewals[0]);
  vi.advanceTimersByTime(900000);
  const renew = { token: r.token, action: "renew" };
  const [renewed, duplicate] = (await Promise.all([
    cards.resolve(renew, signal),
    cards.resolve(renew, signal),
  ])) as any[];
  expect(duplicate.isError).toBe(true);
  const token = renewed._meta.next.token;
  const edits = pageEdits(r).map((e, i) => ({ ...e, id: renewed.replacementIds[i] }));
  const click = (i: number) => cards.resolve({ token, action: "send_one", edits: [{ ...edits[i], files }] }, signal);
  expect((await click(0)).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  const sent = (await click(1)) as any;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0].raw.toString()).toContain("picked.txt");
  vi.advanceTimersByTime(900000);
  const late = sent._meta.next.token;
  await cards.resolve({ token: late, action: "cancel" }, signal);
  expect((await cards.resolve({ token: late, action: "renew" }, signal)).isError).toBe(true);
  cards.close();
});
it("preserves privacy checks for every original address even after removing a completed page", async () => {
  vi.useFakeTimers();
  const cards = new CardSession(() => true, 0);
  const r = ((await session().call("send_email", separate, cards)) as any)._meta.review;
  const [a, b, c] = pageEdits(r);
  const sent = (await cards.resolve({ token: r.token, action: "send_one", edits: [a] }, signal)) as any;
  vi.advanceTimersByTime(900000);
  const fresh = (await cards.resolve({ token: sent._meta.next.token, action: "renew" }, signal)) as any;
  const edits = [b, c].map((e, i) => ({ ...e, id: fresh.replacementIds[i], body: to[0] }));
  await cards.resolve({ token: fresh._meta.next.token, action: "dispatch", edits }, signal);
  expect(submit).toHaveBeenCalledTimes(1);
  cards.close();
});

it("shows the provider budget, blocks oversized paths and enforces the final wire size before SMTP", async () => {
  const limits = { attachmentBytes: 12, messageBytes: 5000, fallback: false };
  const provider = { outgoingLimits: async () => limits, submitPrepared: submit } as unknown as MailProvider;
  const s = createToolSession(async () => provider);
  const outside = mkdtempSync("临时文件_限额_");
  const file = join(outside, "sample.txt");
  const cards = new CardSession(() => true, 0, async () => resolve(file));
  try {
    writeFileSync(file, "1234567890123");
    const single = { ...args, to: [to[0]], attachments: [file] };
    const refused = await s.call("send_email", single, cards);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("超大附件");
    writeFileSync(file, "123456789012");
    const prepared = (await s.call("send_email", single, cards)) as any;
    const r = prepared._meta.review;
    expect(r.limits).toEqual(limits);
    const signal = new AbortController().signal;
    const badDrop = { name: "b.txt", size: 13, ref: "drop-" + "f".repeat(32), offset: 0, bytes: Buffer.alloc(13).toString("base64") };
    expect((await cards.resolve({action:"drop", id:r.id, token:r.token, drop:badDrop},signal)).isError).toBe(true);
    const chosen = await cards.resolve({action:"pick",id:r.id,token:r.token},signal);
    const edits = dispatch(r);
    edits.edits[0].files.push((chosen._meta?.file as any).ref);
    expect((await cards.resolve(edits,signal)).isError).toBe(true);
    const answer = await cards.resolve(dispatch(r,"x".repeat(6000)),signal);
    expect(answer.content[0].text).toContain("编码后整封邮件");
    expect(submit).not.toHaveBeenCalled();
    expect(report(r.id)).toContain("cancelled");
  } finally {
    cards.close();
    rmSync(outside,{recursive:true,force:true});
  }
});
