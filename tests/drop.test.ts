import { expect, it, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardSession, cardAction } from "../src/card.js";
import { createToolSession } from "../src/product-tools.js";
import { clearSendLimit } from "../src/tools/write.js";
import type { MailProvider } from "../src/providers/interface.js";
import type { PreparedDelivery } from "../src/providers/delivery.js";
import { pageEdits } from "./review-fixture.js";
const account = "upload";
const to = ["alice@example.com", "bob@example.com"];
let root: string, cards: CardSession, r: any;
const submit = vi.fn(async (wire: PreparedDelivery) => ({
  status: "accepted",
  accepted: wire.envelope.to,
  rejected: [],
}));
const signal = new AbortController().signal;
const ref = "drop-" + "a".repeat(32);
const content = Buffer.from("drop test");
function upload(fields: Record<string, unknown> = {}, id = r.pages[0].id) {
  return cards.resolve(
    {
      token: r.token,
      id,
      action: "drop",
      drop: { name: "材料.txt", ref, size: content.length, offset: 0, bytes: content.toString("base64"), ...fields },
    },
    signal,
  );
}
function one(index: number, files: string[]) {
  return cards.resolve({ token: r.token, action: "send_one", edits: [{ ...pageEdits(r)[index], files }] }, signal);
}
beforeEach(async () => {
  root = mkdtempSync("临时文件_拖入测试_");
  vi.stubEnv("MAILASTER_CONFIG_DIR", root);
  vi.stubEnv("MAILASTER_LOG_DIR", root);
  clearSendLimit(account);
  submit.mockClear();
  writeFileSync(
    join(root, "accounts.json"),
    JSON.stringify({
      accounts: {
        [account]: {
          provider: "imap",
          preset: "fudan",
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
  const session = createToolSession(async () => ({ submitPrepared: submit }) as unknown as MailProvider);
  cards = new CardSession(() => true, 0);
  r = (
    (await session.call(
      "send_email",
      { account, to, confirm_new_recipient: true, subject: "subject", body: "body" },
      cards,
    )) as any
  )._meta.review;
});
afterEach(() => {
  cards.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
it("keeps file drops private and page-scoped, and waits for a separate send decision", async () => {
  expect(cardAction._meta.ui.visibility).toEqual(["app"]);
  expect(r.dropBytes).toBeGreaterThan(0);
  const response = await upload();
  expect(response).toMatchObject({ received: content.length });
  for (const hidden of [ref, content.toString("base64"), "材料.txt", r.token])
    expect(JSON.stringify(response)).not.toContain(hidden);
  expect((await upload()).isError).toBe(true);
  expect((await one(1, [ref])).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  await one(0, [ref]);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][0].raw.toString()).toContain(content.toString("base64"));
});
it.each([
  { name: "../outside" },
  { name: "C:\\x" },
  { name: "a\nBcc: other" },
  { name: "隐藏\u202e码" },
  { name: "mail.eml" },
  { name: "accounts.json" },
  { name: "." },
  { size: 26214401 },
  { size: -1 },
  { bytes: "%%%=" },
  { offset: 4 },
  { ref: "file.txt" },
  { path: "/not/an/input" },
  { bytes: "Zg==" },
  { size: 0 },
])("refuses invalid data %j", async (input) => {
  expect((await upload(input)).isError).toBe(true);
  expect((await one(0, [ref])).isError).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});

it("only registers a complete, ordered stream and carries the file through a fresh review", async () => {
  vi.useFakeTimers();
  const first = Buffer.alloc(r.dropBytes, 27),
    tail = Buffer.from("final");
  const part = { size: first.length + tail.length, bytes: first.toString("base64") };
  expect(await upload(part)).toMatchObject({ received: first.length });
  expect((await one(0, [ref])).isError).toBe(true);
  const last = { size: part.size, offset: first.length, bytes: tail.toString("base64") };
  expect(await upload(last)).toMatchObject({ received: part.size });
  vi.advanceTimersByTime(16 * 60000);
  expect((await upload({ ref: "drop-" + "b".repeat(32) })).isError).toBe(true);
  const result = (await cards.resolve({ action: "renew", token: r.token }, signal)) as any;
  expect(submit).not.toHaveBeenCalled();
  r.token = result._meta.next.token;
  r.pages.forEach((p: any, i: number) => (p.id = result.replacementIds[i]));
  expect((await one(1, [ref])).isError).toBe(true);
  await one(0, [ref]);
  expect(submit).toHaveBeenCalledOnce();
  const mime = submit.mock.calls[0][0].raw.toString().replace(/\r\n/g, "");
  expect(mime.includes(Buffer.concat([first, tail]).toString("base64"))).toBe(true);
});

it.each(["wrong-page", "missing-bytes", "renew", "cancel", "disconnect"])(
  "discards incomplete streams on %s",
  async (mode) => {
    vi.useFakeTimers();
    const start = { size: r.dropBytes + 1, bytes: Buffer.alloc(r.dropBytes, 12).toString("base64") };
    expect(await upload(start)).toMatchObject({ received: r.dropBytes });
    if (mode === "renew") {
      vi.advanceTimersByTime(300000);
      const next = (await cards.resolve({ action: "renew", token: r.token }, signal)) as any;
      r.token = next._meta.next.token;
    }
    if (mode === "cancel") await cards.resolve({ action: "cancel", token: r.token }, signal);
    if (mode === "disconnect") cards.close();
    const last = { size: start.size, offset: mode === "missing-bytes" ? r.dropBytes - 1 : r.dropBytes, bytes: "YQ==" };
    expect((await upload(last, r.pages[mode === "wrong-page" ? 1 : 0].id)).isError).toBe(true);
    expect((await one(0, [ref])).isError).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  },
);
it("rejects a dropped class list during preflight before any message can leave", async () => {
  const data = Buffer.from(to.join("\n"));
  expect(await upload({ bytes: data.toString("base64"), size: data.length }, r.pages[1].id)).toMatchObject({
    received: data.length,
  });
  const edits = pageEdits(r);
  edits[1].files.push(ref);
  await cards.resolve({ action: "dispatch", token: r.token, edits }, signal);
  expect(submit).not.toHaveBeenCalled();
});
