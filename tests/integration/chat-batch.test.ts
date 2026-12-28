import { dispatch } from "../review-fixture.js";
import { it, expect, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { ImapProvider } from "../../src/providers/imap.js";
import { startMailboxFixture } from "./fixture-environment.mjs";
import { createToolSession } from "../../src/product-tools.js";
import { ChatReviews, report } from "../../src/chat-review.js";
import "../../src/tools/write.js";
import "../../src/tools/actions.js";
import { clearSendLimit } from "../../src/tools/write.js";
import { CardSession } from "../../src/card.js";

async function setupMailbox() {
  const fixture = await startMailboxFixture();
  const dir = fixture.env.MAILASTER_CONFIG_DIR;
  vi.stubEnv("MAILASTER_CONFIG_DIR", dir);
  vi.stubEnv("MAILASTER_LOG_DIR", fixture.env.MAILASTER_LOG_DIR);
  const ports = JSON.parse(readFileSync(join(dir, "fixture-ports.json"), "utf8"));
  const host = "127.0.0.1",
    auth = { user: "sender@example.com", pass: "synthetic-fixture-only" };
  const tls = { ca: readFileSync(fixture.env.NODE_EXTRA_CA_CERTS) };
  const imap = new ImapFlow({ host, auth, tls, port: ports.imap, secure: true, logger: false });
  const smtp = nodemailer.createTransport({ host, auth, tls, port: ports.smtp, requireTLS: true });
  const provider = new ImapProvider(imap, smtp, auth.user, "sender");
  clearSendLimit("sender");
  return { fixture, imap, provider };
}

it("preserves the position and bytes of the inline image in a multipart alternative forward", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  try {
    await fixture.control({ seed: "related" });
    await imap.connect();
    const [source] = await provider.searchMessages("", 1);
    const session = createToolSession(async () => provider);
    const cards = new CardSession(() => true);
    const result = (await session.call(
      "forward_email",
      {
        account: "sender",
        message_id: source.id,
        to: ["receiver@example.com"],
        message: "请看路线图",
        confirm_new_recipient: true,
      },
      cards,
    )) as any;
    const review = result._meta?.review;
    expect(review, result.content[0].text).toBeDefined();
    expect(review.quote).toMatch(/入口\s*【内嵌图片 1】\s*出口/);
    expect(review.pages[0].files).toMatchObject([{ name: "路线.png", cid: true, original: true }]);
    const receipt = await cards.resolve(dispatch(review, "修改后的开头"), new AbortController().signal);
    expect(receipt.content[0].text).toContain("SMTP accepted");
    const [received] = await fixture.control({ reply_report: true });
    expect(received.body).toMatch(/修改后的开头[\s\S]+入口\s*<img src="cid:guide@example.com"[^>]*>\s*出口/);
    expect(received.body).not.toMatch(/SECRET|track|plain version/);
    expect(received.cids).toEqual(["<guide@example.com>"]);
    expect(received.files).toEqual(["inline-fixture"]);
  } finally {
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("delivers the card edit on a saved reply, preserves threading and attachment, then cleans the draft", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  try {
    await fixture.control({ seed: "thread" });
    await imap.connect();
    const [source] = await provider.searchMessages("", 1);
    const session = createToolSession(async () => provider);
    const file = join(fixture.directory, "说明.txt");
    writeFileSync(file, "这是附件");
    const draft = await session.call("reply_email", {
      account: "sender",
      message_id: source.id,
      save_as_draft: true,
      attachments: [file],
      body: "原定周五",
    });
    const id = draft.content[0].text.match(/Draft ID: (\S+)/)?.[1];
    expect(id, draft.content[0].text).toBeTruthy();
    const cards = new CardSession(() => true);
    const request = (await session.call(
      "send_draft",
      { account: "sender", draft_id: id, confirm_new_recipient: true },
      cards,
    )) as any;
    const review = request._meta?.review;
    expect(review, request.content[0].text).toBeDefined();
    expect(review.quote).toContain("> original thread");
    expect(review.pages.map((p: any) => p.body)).toEqual(["原定周五"]);
    expect(review.pages[0].files[0]).toMatchObject({ name: "说明.txt", size: 12 });
    const edit = "改为周四。\n\n谢谢！";
    const result = await cards.resolve(dispatch(review, edit), new AbortController().signal);
    expect(result.content[0].text).toContain("SMTP accepted");
    expect(await provider.listDrafts(5)).toHaveLength(0);
    const [received] = await fixture.control({ reply_report: true });
    expect(received).toMatchObject({
      to: "receiver@example.com",
      reply: "<original@example.com>",
      references: "<ancestor@example.com> <original@example.com>",
      files: ["这是附件"],
    });
    expect(received.body.replace(/\r\n/g, "\n")).toContain(edit + "\n\n" + review.quote);
    expect(received.body).not.toContain("原定周五");
  } finally {
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("keeps each edited forward introduction with the displayed recipient", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    const [source] = await provider.searchMessages("", 1);
    const session = createToolSession(async () => provider);
    const cards = new CardSession(() => true, 0);
    const to = ["person7@example.com", "person3@example.com"];
    const individual_bodies = ["第一组", "第二组"];
    const result = (await session.call(
      "forward_email",
      {
        account: "sender",
        message_id: source.id,
        to,
        individual_bodies,
        confirm_new_recipient: true,
      },
      cards,
    )) as any;
    const review = result._meta?.review;
    expect(review.pages, result.content[0].text).toMatchObject(
      to.map((addr, i) => ({ to: [addr], body: individual_bodies[i] })),
    );
    const bodies = ["第一组改到周四", "第二组周五"];
    const receipt = await cards.resolve(dispatch(review, ...bodies), new AbortController().signal);
    expect(receipt.content[0].text.match(/SMTP accepted/g), receipt.content[0].text).toHaveLength(2);
    const copies = await fixture.control({ class_report: true });
    expect(copies).toHaveLength(2);
    for (const [address, visible, cc, bcc, body] of copies) {
      const i = to.indexOf(address);
      expect(i).toBeGreaterThanOrEqual(0);
      expect([visible, cc, bcc]).toEqual([address, null, null]);
      expect(body).toContain(bodies[i]);
      expect(body).not.toContain(bodies[1 - i]);
      expect(body).toContain("通知正文");
    }
  } finally {
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("reviews a synthetic class once and receives 36 private copies with the edited note, quote and original bytes", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    const [source] = await provider.searchMessages("", 1);
    const session = createToolSession(async () => provider);
    const to = Array.from({ length: 36 }, (_, i) => "person" + i + "@example.com");
    const args = {
      account: "sender",
      message_id: source.id,
      to: [...to, to[0]],
      message: "周五",
      confirm_new_recipient: true,
    };
    const edit = "调整为周四。\n\n谢谢大家！";
    const review = vi.fn(async (items) => items.map(() => edit));
    const mock = new ChatReviews(review, () => true, 0);
    const result = await session.call("forward_email", args, mock);
    const text = result.content[0].text;
    expect(review, text).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0]).toHaveLength(36);
    expect(text.match(/SMTP accepted/g), text).toHaveLength(36);
    expect(report(text.match(/[0-9a-f]{8}/)![0])).toContain("36.");
    const copies = await fixture.control({ class_report: true });
    expect(copies).toHaveLength(36);
    for (const [address, visible, cc, bcc, body, files] of copies) {
      expect([visible, cc, bcc]).toEqual([address, null, null]);
      expect(body.replace(/\r\n/g, "\n")).toContain(edit);
      expect(body).toContain("通知正文");
      expect(body).not.toMatch(/class@|person\d+@/);
      expect(files).toEqual(["fixture-only"]);
    }
  } finally {
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 90000);

it("cancels before a three-person file-based forward, then shares only the edited introduction and test attachment", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    const session = createToolSession(async () => provider);
    const cards = new CardSession(() => true, 0);
    const recipients = ["person3@example.com", "person2@example.com", "person1@example.com"];
    const list = join(fixture.directory, "list.txt");
    const file = join(fixture.directory, "check.txt");
    writeFileSync(list, recipients.join("\n"));
    writeFileSync(file, "MailAster 测试附件");
    const source = await session.call("create_draft", {
      account: "sender",
      to: [],
      subject: "[MailAster 测试] 通知",
      body: "合成材料",
      attachments: [file],
    });
    const id = source.content[0].text.match(/Draft ID: (\S+)/)?.[1];
    expect(id, source.content[0].text).toBeTruthy();
    const args = {
      account: "sender",
      message_id: id,
      to: [],
      recipient_file: list,
      message: "原定周五",
      confirm_new_recipient: true,
      confirm_external_forward: true,
    };
    const open = async () => {
      const request = await session.call("forward_email", args, cards);
      const review = (request as any)._meta?.review;
      expect(review.pages, request.content[0].text).toMatchObject(
        recipients.map((addr) => ({ to: [addr], cc: [], bcc: [], body: "原定周五" })),
      );
      expect(review.quote).toContain("合成材料");
      expect(review.pages[0].files).toMatchObject([{ name: "check.txt", original: true }]);
      return review;
    };
    const signal = new AbortController().signal;
    const first = await open();
    await cards.resolve({ token: first.token, action: "cancel" }, signal);
    expect(await fixture.control({ class_report: true })).toEqual([]);
    const second = await open();
    expect(second.token).not.toBe(first.token);
    const edited = "改到周四。\n\n谢谢！";
    const receipt = await cards.resolve(dispatch(second, edited), signal);
    expect(receipt.content[0].text.match(/SMTP accepted/g), receipt.content[0].text).toHaveLength(3);
    const copies = await fixture.control({ class_report: true });
    expect(copies.map((entry: string[]) => entry[0]).sort()).toEqual([...recipients].sort());
    for (const [address, visible, cc, bcc, body, files] of copies) {
      expect([visible, cc, bcc]).toEqual([address, null, null]);
      expect(body.replace(/\r\n/g, "\n")).toContain(edited + "\n\n" + second.quote);
      expect(body).not.toMatch(/原定周五|person\d+@/);
      expect(files).toEqual(["MailAster 测试附件"]);
    }
    expect(await provider.listDrafts(5)).toHaveLength(1);
  } finally {
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("rechecks a forwarded draft without files after an external edit", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    const session = createToolSession(async () => provider);
    const cards = new CardSession(() => true, 0);
    const id = await provider.createDraft(["receiver@example.com"], "通知", "第一版");
    const result = await session.call(
      "forward_email",
      { account: "sender", to: ["person3@example.com"], message_id: id, message: "说明", confirm_new_recipient: true },
      cards,
    );
    const review = (result as any)._meta?.review;
    expect(review, result.content[0].text).toBeDefined();
    await provider.updateDraft(id, ["receiver@example.com"], "通知", "第二版");
    const receipt = await cards.resolve(dispatch(review, "说明"), new AbortController().signal);
    expect(await fixture.control({ class_report: true })).toEqual([]);
    expect(receipt.content[0].text).not.toContain("SMTP accepted");
  } finally {
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("delivers one personalized page first and the remainder with additions, replacement and removal", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  const path = (n: number) => join(fixture.directory, "文件-" + n + ".txt");
  const picker = vi.fn().mockResolvedValueOnce(path(4)).mockResolvedValueOnce(path(5));
  const cards = new CardSession(() => true, 0, picker);
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    for (let i = 1; i <= 5; i++) writeFileSync(path(i), "附件内容" + i);
    const messages = ["person1@example.com", "receiver@example.com", "person3@example.com"].map((to, i) => ({
      to,
      body: "正文" + i,
      subject: "主题" + i,
      attachments: [path(i + 1)],
    }));
    const session = createToolSession(async () => provider);
    const request = (await session.call(
      "send_email",
      { account: "sender", messages, confirm_new_recipient: true },
      cards,
    )) as any;
    const review = request._meta.review;
    expect(JSON.stringify(request)).not.toContain(fixture.directory);
    const signal = new AbortController().signal;
    const [a, b, c] = dispatch(review).edits;
    const pick = async (id: string) => {
      const result = (await cards.resolve({ token: review.token, action: "pick", id }, signal)) as any;
      expect(JSON.stringify(result.content)).not.toContain(".txt");
      expect(JSON.stringify(result._meta)).not.toContain(fixture.directory);
      return result._meta.file.ref;
    };
    const replace = await pick(b.id),
      add = await pick(a.id);
    const one = (edit: any) => cards.resolve({ token: review.token, action: "send_one", edits: [edit] }, signal);
    expect((await one({ ...c, files: [replace] })).isError).toBe(true);
    expect((await one({ ...b, files: [replace, replace] })).isError).toBe(true);
    expect(await fixture.control({ class_report: true })).toHaveLength(0);
    const first = (await one({ ...b, subject: "第二封已修改", body: "单独正文", files: [replace] })) as any;
    expect(await fixture.control({ reply_report: true })).toMatchObject([
      {
        subject: "第二封已修改",
        to: messages[1].to,
        files: ["附件内容4"],
        body: expect.stringContaining("单独正文"),
      },
    ]);
    expect(await fixture.control({ class_report: true })).toHaveLength(0);
    await cards.resolve(
      {
        token: first._meta.next.token,
        action: "dispatch",
        edits: [
          { ...a, files: [0, add] },
          { ...c, files: [] },
        ],
      },
      signal,
    );
    expect(await fixture.control({ class_report: true })).toEqual([
      [messages[0].to, messages[0].to, null, null, expect.stringContaining("正文0"), ["附件内容1", "附件内容5"]],
      [messages[2].to, messages[2].to, null, null, expect.stringContaining("正文2"), []],
    ]);
    expect(await fixture.control({ reply_report: true })).toHaveLength(1);
    expect(picker).toHaveBeenCalledTimes(2);
  } finally {
    cards.close();
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("preflights a changed last file before sending the first envelope", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  const file = join(fixture.directory, "same.txt");
  const cards = new CardSession(
    () => true,
    0,
    async () => file,
  );
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    writeFileSync(file, "before");
    const session = createToolSession(async () => provider);
    const request = (await session.call(
      "send_email",
      {
        account: "sender",
        messages: [0, 1].map((i) => ({
          to: "person" + i + "@example.com",
          body: "正文" + i,
          subject: "主题" + i,
        })),
        confirm_new_recipient: true,
      },
      cards,
    )) as any;
    const r = request._meta.review;
    const signal = new AbortController().signal;
    const payload = dispatch(r);
    const selection = (await cards.resolve({ token: r.token, action: "pick", id: r.pages[1].id }, signal)) as any;
    payload.edits[1].files.push(selection._meta.file.ref);
    writeFileSync(file, "edited");
    await cards.resolve(payload, signal);
    expect(await fixture.control({ class_report: true })).toHaveLength(0);
  } finally {
    cards.close();
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);

it("delivers a complete 100-page review as separate messages in the loopback mailbox", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  const cards = new CardSession(() => true, 0);
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    const session = createToolSession(async () => provider);
    const messages = Array.from({ length: 100 }, (_, i) => ({
      to: "person" + i + "@example.com",
      subject: "独立通知 " + i,
      body: "正文 " + i,
    }));
    const request = (await session.call(
      "send_email",
      { account: "sender", messages, confirm_new_recipient: true },
      cards,
    )) as any;
    expect(request._meta?.review.pages, request.content[0].text).toHaveLength(100);
    const receipt = await cards.resolve(dispatch(request._meta.review), new AbortController().signal);
    expect(receipt.content[0].text.match(/SMTP accepted/g)).toHaveLength(100);
    const copies = await fixture.control({ class_report: true });
    expect(copies).toHaveLength(100);
    copies.forEach(([address, visible, cc, bcc, body]: any[], i: number) => {
      expect([address, visible, cc, bcc, body.trim()]).toEqual([
        messages[i].to,
        messages[i].to,
        null,
        null,
        messages[i].body,
      ]);
    });
  } finally {
    cards.close();
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 90000);

it("delivers dropped files only to their selected page, including a multi-chunk attachment", async () => {
  const { fixture, imap, provider } = await setupMailbox();
  const cards = new CardSession(() => true, 0);
  try {
    await fixture.control({ seed: "class" });
    await imap.connect();
    const session = createToolSession(async () => provider);
    const to = ["person1@example.com", "person2@example.com"];
    const { review: r } = (
      (await session.call(
        "send_email",
        { account: "sender", to, body: "附件验证", subject: "拖入", confirm_new_recipient: true },
        cards,
      )) as any
    )._meta;
    const payload = dispatch(r);
    const signal = new AbortController().signal;
    const files = ["测试附件".repeat(9000), "第二份文件"];
    for (const [i, text] of files.entries()) {
      const data = Buffer.from(text);
      const ref = "drop-" + String(i).repeat(32);
      for (let offset = 0; offset < data.length; offset += r.dropBytes) {
        const chunk = data.subarray(offset, offset + r.dropBytes);
        const ack = await cards.resolve(
          {
            action: "drop",
            id: r.pages[1].id,
            token: r.token,
            drop: { name: "合成" + i + ".txt", size: data.length, offset, bytes: chunk.toString("base64"), ref },
          },
          signal,
        );
        expect(ack.received).toEqual(offset + chunk.length);
      }
      payload.edits[1].files.push(ref);
    }
    expect(await fixture.control({ class_report: true })).toEqual([]);
    await cards.resolve(payload, signal);
    const result = (await fixture.control({ class_report: true })) as any[];
    expect(result).toHaveLength(2);
    expect(result[0][0]).toBe(to[0]);
    expect(result[0][5]).toEqual([]);
    expect(result[1][0]).toBe(to[1]);
    expect(result[1][5]).toEqual(files);
  } finally {
    cards.close();
    provider.close();
    vi.unstubAllEnvs();
    await fixture.close();
  }
}, 30000);
