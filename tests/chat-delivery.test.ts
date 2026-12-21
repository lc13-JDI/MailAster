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
  const stop = { token, action: "cancel", bodies: [] };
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
    const { id, token } = result._meta.review;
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
    await cards.resolve({ token, action: "dispatch", bodies: ["已核对"] }, new AbortController().signal);
    expect(submit).not.toHaveBeenCalled();
    cards.close();
  },
);
it("stops the rest on lost DATA, including after restart", async () => {
  submit.mockRejectedValueOnce(Error("lost DATA"));
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", args, cards)) as any;
  const action = { action: "dispatch", token: result._meta.review.token, bodies: ["周四\n\n请确认"] };
  const signal = new AbortController().signal;
  const receipt = await cards.resolve(action, signal);
  expect(receipt.content[0].text).toContain("SMTP unknown");
  expect(receipt.content[0].text.match(/cancelled/g)).toHaveLength(2);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0].raw.toString()).toContain("周四\r\n\r\n请确认");
  expect((await new CardSession(() => true).resolve(action, signal)).isError).toBe(true);
  expect(submit).toHaveBeenCalledTimes(1);
});
it("makes status available immediately and records all expired copies without a send", async () => {
  vi.useFakeTimers();
  const cards = new CardSession(() => true, 0);
  const result = (await session().call("send_email", args, cards)) as any;
  const { id } = result._meta.review;
  expect(report(id).match(/尚未提交/g)).toHaveLength(3);
  vi.advanceTimersByTime(300001);
  expect(report(id).match(/cancelled/g)).toHaveLength(3);
  expect(submit).not.toHaveBeenCalled();
});
it.each(["before", "during"])("honors a stop from a different session %s delivery", async (stage) => {
  const cards = new CardSession(() => true, 0);
  const other = new CardSession(() => true, 0);
  const result = (await session().call("send_email", args, cards)) as any;
  const { id, token } = result._meta.review;
  if (stage === "before") other.reviews.stop(id);
  else
    submit.mockImplementationOnce(async (wire) => {
      other.reviews.stop(id);
      return { status: "accepted", accepted: wire.envelope.to, rejected: [] };
    });
  await cards.resolve({ token, action: "dispatch", bodies: ["中文"] }, new AbortController().signal);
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
  const r = await cards.resolve(
    { action: "dispatch", token: result._meta.review.token, bodies: ["中文"] },
    new AbortController().signal,
  );
  expect(r.content[0].text).toContain("SMTP partial");
  expect(r.content[0].text).toContain("拒绝序号 2");
  expect(r.content[0].text).not.toContain("@");
});
it("keeps a rejected recipient distinct, retains the per-person edits and takes the default pause", async () => {
  const edits = ["甲", "乙", "丙"];
  submit.mockImplementationOnce(async (wire) => ({ status: "rejected", accepted: [], rejected: wire.envelope.to }));
  const cards = new CardSession(() => true);
  const result = (await session().call("send_email", { ...args, individual_bodies: edits }, cards)) as any;
  expect(result._meta.review.bodies).toEqual(edits);
  const start = Date.now();
  const r = await cards.resolve(
    { action: "dispatch", token: result._meta.review.token, bodies: edits },
    new AbortController().signal,
  );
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
    id:"parent", from:"同学 <friend@example.net>", to:["sender@example.com"], cc:[], bcc:[],
    subject:"讨论", date:"2026-03-01T01:10:00Z", rfcMessageId:id,
    bodyIsHtml:true, body:"<div>中文原信</div><div><br></div><div>末段</div>", attachments:[],
  };
  const testSession = createToolSession(async () => ({
    type:"imap", readMessage:vi.fn().mockResolvedValue(source),
    getReplyHeaders:async()=>({inReplyTo:id,references:id}), submitPrepared:submit,
  }) as unknown as MailProvider);
  const cards = new CardSession(() => true, 0);
  const result = await testSession.call("reply_email",{account,message_id:"parent",body:"换掉这句话"},cards) as any;
  const review = result._meta.review;
  expect(review.from).toBe("林小雨 <sender@example.com>");
  expect(review.quote).toContain("中文原信");
  expect(review.bodies).toEqual(["换掉这句话"]);
  expect(submit).not.toHaveBeenCalled();
  await cards.resolve({token:review.token, action:"dispatch", bodies:["已编辑 <确认>"]},new AbortController().signal);
  expect(submit).toHaveBeenCalledTimes(1);
  const wire = submit.mock.calls[0][0];
  expect(wire.envelope).toEqual({from:"sender@example.com",to:["friend@example.net"]});
  const raw=wire.raw.toString();
  expect(raw).toContain("From: =?utf-8?B?"+Buffer.from("林小雨").toString("base64")+"?= <sender@example.com>");
  expect(raw).toContain("To: =?utf-8?B?"+Buffer.from("同学").toString("base64")+"?= <friend@example.net>");
  expect(raw).toContain("In-Reply-To: "+id);
  expect(raw).toContain("References: "+id);
  const parts=raw.split("Content-Transfer-Encoding: base64\r\n\r\n").slice(1)
    .map(part=>Buffer.from(part.split("\r\n--")[0],"base64").toString());
  expect(parts).toHaveLength(2);
  expect(parts[0]).toContain("已编辑 <确认>");
  expect(parts[1]).toContain("<div>已编辑 &lt;确认&gt;</div>");
  expect(parts[1]).toContain("<div>中文原信</div><div><br></div><div>末段</div>");
  expect(parts.join("")).not.toContain("换掉这句话");
  cards.close();
});
