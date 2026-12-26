import { it, expect } from "vitest";
import { quoteMessage, splitReply, mergeBody, composeBody } from "../src/conversation.js";
import { buildRawMimeMessage } from "../src/providers/mime.js";
it("retains safe inline image bytes and omits active content and remote references", () => {
  const files = [
    { filename: "图.png", mimeType: "image/png", cid: "inline.1@example.com", data: Buffer.from("fixture") },
  ];
  const composed = composeBody("上文 <安全>", "历史 <script>外部</script>", false, files);
  expect(composed.html).toBe(true);
  expect(composed.body).toContain('src="cid:inline.1@example.com"');
  expect(composed.body).not.toContain("<script>");
  const raw = buildRawMimeMessage({
    to: ["a@example.com"],
    subject: "demo",
    ...composed,
    attachments: files,
  }).toString();
  expect(raw).toContain("Content-ID: <inline.1@example.com>");
  expect(raw).toContain("Content-Disposition: inline;");
  expect(raw).toContain(files[0].data.toString("base64"));
});
import { replyRecipients } from "../src/providers/headers.js";
import type { EmailMessage } from "../src/providers/interface.js";
const original = {
  from: "同学 <peer@example.com>",
  date: "2026-01-01",
  to: ["me@example.com"],
  subject: "课程",
  body: "中文\n\n> 前一封\n签名",
  bcc: ["secret@example.com"],
  cc: [],
  attachments: [],
} as unknown as EmailMessage;
it("preserves nested history, blank lines and signatures below an editable reply", () => {
  const q = quoteMessage(original, "reply");
  expect(q).toContain("> 中文\n> \n> > 前一封\n> 签名");
  expect(splitReply(mergeBody("你好", q))).toEqual({ body: "你好", quote: q });
});
it("never quotes Bcc or a private list and excludes self even on ordinary reply", () => {
  expect(quoteMessage({ ...original, to: ["class@example.com"] }, "forward", true)).not.toMatch(/secret|class@/);
  expect(replyRecipients({ ...original, replyTo: "me@example.com" }, false, original.to).to).toEqual([]);
});
it("strips active markup and hidden text from HTML history", () => {
  const quote = quoteMessage(
    { ...original, bodyIsHtml: true, body: "<p>可见</p><script>SECRET</script><div hidden>SECRET</div>" },
    "reply",
  );
  expect(quote).toContain("可见");
  expect(quote).not.toMatch(/script|SECRET/);
});

it("keeps CID images between the right paragraphs with visible link text and no remote or hidden content", () => {
  const files = [{ filename: "示意图.png", mimeType: "image/png", cid: "fig@example.com", data: Buffer.from("png") }];
  const q = quoteMessage(
    {
      ...original,
      bodyIsHtml: true,
      attachments: [{ ...files[0], id: "3", size: 3 }],
      body:
        '<p>第一段</p><img src="cid:fig@example.com"><img src="https://example.com/track"><p>第二段</p>' +
        '<a href="https://example.com/x?a=1&amp;b=2">说明<span hidden>SECRET</span></a>',
    },
    "forward",
  );
  expect(q).toContain("说明 (https://example.com/x?a=1&b=2)");
  expect(q).toContain("【内嵌图片 1】");
  const composed = composeBody("备注", q, false, files);
  expect(composed.body).toMatch(/第一段[\s\S]+<img src="cid:fig@example.com"[\s\S]+第二段/);
  expect(composed.body.match(/<img /g)).toHaveLength(1);
  expect(composed.body).not.toMatch(/track|SECRET|【内嵌图片/);
});
it("conceals pasted recipient headers and their continuation lines when forwarding a class notice", () => {
  const q = quoteMessage(
    {
      ...original,
      body: "带名单\n> To: first@example.com,\n>   next@example.com\n> 抄送：助教\n  Bcc: blind@example.com\n保留正文",
    },
    "forward",
    true,
  );
  expect(q).toContain("保留正文");
  expect(q).not.toMatch(/first@|next@|助教|blind@/);
});
it("hides the original group even for a forward to just one person", () => {
  const group = Array.from({ length: 40 }, (_, i) => "peer" + i + "@example.com");
  const source = {
    ...original,
    to: group,
    cc: ["tutor@example.com"],
    body: "事项说明\n收件人：peer3@example.com\n  peer4@example.com\n会议安排",
  };
  const quote = quoteMessage(source, "forward");
  expect(quote).toContain("已隐藏原收件名单");
  expect(quote).not.toMatch(/peer\d+@|tutor@/);
  expect(quote).toContain("会议安排");
  expect(quoteMessage(original, "forward")).toContain("收件人：me@example.com");
});
