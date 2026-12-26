import { reviewHtml } from "./review-ui.js";
import { randomBytes } from "node:crypto";
import type { PendingSend } from "./pending.js";
import type { MailProvider } from "./providers/interface.js";
import type { ToolResult } from "./tools/registry.js";
import { ChatReviews } from "./chat-review.js";
import { hiddenCharacterCount } from "./cli.js";

export const resource = {
  uri: "ui://mailaster/review-v1.html",
  name: "MailAster 邮件审阅",
  mimeType: "text/html;profile=mcp-app",
};
export const cardAction = {
  name: "review_interaction",
  description: "Private MailAster card action. Only the displayed card can respond.",
  inputSchema: {
    type: "object" as const,
    properties: {
      token: { type: "string" },
      action: { enum: ["cancel", "dispatch"] },
      bodies: { type: "array", items: { type: "string" }, maxItems: 100 },
    },
    required: ["token", "action", "bodies"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  _meta: { ui: { visibility: ["app"] }, "openai/visibility": "private", "openai/widgetAccessible": true },
};

const denied = (): ToolResult => ({
  isError: true,
  content: [{ type: "text", text: "审阅不可用、已失效或已有决定。请查原编号。" }],
});
type Provider = (alias: string) => Promise<MailProvider>;
type Card = { items: PendingSend[]; getProvider: Provider; expires: number; release: () => void; signal: AbortSignal };

// The opaque value is sent in the host's component-only metadata. Do not
// expose it through text, structuredContent, files, status or the CLI.
export class CardSession {
  private readonly cards = new Map<string, Card>();
  private readonly decisions = new Map<string, string[] | undefined>();
  readonly reviews: ChatReviews;
  constructor(
    private readonly connected: () => boolean,
    pauseMs = 6100,
  ) {
    this.reviews = new ChatReviews(async (items) => this.decisions.get(items[0].id), connected, pauseMs);
  }
  close() {
    for (const card of this.cards.values()) {
      card.release();
      this.reviews.abandon(card.items);
    }
    this.cards.clear();
    this.reviews.close();
  }
  async open(items: PendingSend[], getProvider: Provider, signal: AbortSignal) {
    const s = items[0];
    if (!this.connected() || signal.aborted || items.some((i) => hiddenCharacterCount(i)) || this.cards.size >= 16)
      return { ...denied(), _meta: undefined };
    const snapshot = structuredClone(items);
    this.reviews.reserve(snapshot);
    const token = randomBytes(32).toString("hex");
    const release = () => {
      this.cards.delete(token);
      clearTimeout(timer);
      signal.removeEventListener("abort", expire);
    };
    const expire = () => {
      release();
      this.reviews.abandon(snapshot);
    };
    const timer = setTimeout(expire, 300000);
    timer.unref();
    signal.addEventListener("abort", expire, { once: true });
    const expires = Date.now() + 300000;
    this.cards.set(token, { items: snapshot, getProvider, expires, signal, release });
    const same = items.every((item) => item.body === s.body);
    const title = items.length > 1 ? "全部发送（" + items.length + " 封）" : "发送";
    return {
      structuredContent: { status: "awaiting-human", reviewId: s.id, count: items.length },
      content: [
        {
          type: "text" as const,
          text: "等待本人在聊天卡片审阅，尚未发送。审阅编号 " + s.id + "。本轮只展示这一张卡片，请结束本轮，勿重复准备。",
        },
      ],
      _meta: {
        review: {
          token,
          expires,
          title,
          id: s.id,
          account: s.account,
          from: s.from,
          subject: s.subject,
          to: items.flatMap((i) => i.to),
          cc: s.cc,
          bcc: s.bcc,
          individual: !!s.batch,
          duplicates: s.duplicates,
          bodies: same ? [s.body] : items.map((i) => i.body),
          quote: s.quote,
          html: s.html,
          files: s.attachments.map((a) => ({ name: a.name, size: a.size, original: !!a.part, cid: !!a.cid })),
          warning: [s.warning, s.reason === "untrusted-read" ? "读过陌生来信，请核实收件人。" : ""]
            .filter(Boolean)
            .join(" "),
        },
      },
    };
  }
  async resolve(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const { token, action, bodies } = args;
    if (
      typeof token !== "string" ||
      !this.connected() ||
      signal.aborted ||
      Object.keys(args).sort().join(",") !== "action,bodies,token" ||
      (action !== "dispatch" && action !== "cancel") ||
      !Array.isArray(bodies)
    )
      return denied();
    const card = this.cards.get(token);
    if (!card || card.expires <= Date.now() || card.signal.aborted) return denied();
    const { items, getProvider } = card;
    const same = items.every((s) => s.body === items[0].body);
    if (
      action === "dispatch" &&
      (bodies.length !== (same ? 1 : items.length) || bodies.some((b) => typeof b !== "string" || b.length > 500000))
    )
      return denied();
    card.release();
    const id = items[0].id;
    this.decisions.set(id, action === "dispatch" ? items.map((_, i) => bodies[same ? 0 : i]) : undefined);
    try {
      return await this.reviews.open(items, getProvider, signal);
    } finally {
      this.decisions.delete(id);
    }
  }
}

export const cardHtml = reviewHtml("mail");
