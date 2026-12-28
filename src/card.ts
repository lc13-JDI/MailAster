import { reviewHtml } from "./review-ui.js";
import { randomBytes } from "node:crypto";
import type { PendingSend, PendingAttachment } from "./pending.js";
import type { MailProvider } from "./providers/interface.js";
import type { ToolResult } from "./tools/registry.js";
import { ChatReviews, type CardStep } from "./chat-review.js";
import { hiddenCharacterCount } from "./cli.js";
import { parseEdit, exactKeys, type PickedFile } from "./review-edits.js";
import { loadAttachmentFromPath } from "./security/attachment-loader.js";
import { sha256 } from "./providers/delivery.js";
import type { ReviewHost } from "./review-host.js";

export const resource = {
  uri: "ui://mailaster/review-v2.html",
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
      action: { enum: ["cancel", "dispatch", "send_one", "pick", "renew"] },
      id: { type: "string" },
      edits: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "subject", "body", "files"],
          properties: {
            id: { type: "string" },
            subject: { type: "string" },
            body: { type: "string", maxLength: 500000 },
            files: { type: "array", items: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }] } },
          },
        },
      },
    },
    required: ["token", "action"],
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
type Card = {
  items: PendingSend[];
  getProvider: Provider;
  signal: AbortSignal;
  decided: Set<string>;
  continuations: Map<string, string>;
  picks: Map<string, PickedFile>;
  lastSubmission: number;
  choosing?: boolean;
};
type LiveCard = { card: Card; expires: number; release: () => void };
const lifetime = 300000;
const gracePeriod = 600000;
const key = () => randomBytes(32).toString("hex");
const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });
function describeFile(a: PendingAttachment, ref: number | string, group: number | string) {
  return { ref, name: a.name, size: a.size, original: !!a.part, cid: !!a.cid, group };
}

// Only component metadata carries live handles. No path, secret or file data
// goes into a model-visible result or the progress report.
export class CardSession {
  private readonly cards = new Map<string, LiveCard>();
  readonly reviews: ChatReviews;
  constructor(
    private readonly connected: () => boolean,
    pauseMs = 6100,
    private readonly chooseFile?: ReviewHost["chooseFile"],
  ) {
    this.reviews = new ChatReviews(async () => undefined, connected, pauseMs);
  }
  close() {
    for (const { card, release } of this.cards.values()) {
      release();
      this.reviews.abandon(card.items);
    }
    this.reviews.close();
  }
  private issue(card: Card, token = key()) {
    const expires = Date.now() + lifetime;
    const release = () => {
      this.cards.delete(token);
      clearTimeout(timer);
      card.signal.removeEventListener("abort", expire);
    };
    const expire = () => {
      release();
      this.reviews.abandon(card.items);
    };
    // After five minutes the only available actions are recheck and cancel.
    // Ten more minutes without a human decision discard the remaining requests.
    const timer = setTimeout(expire, lifetime + gracePeriod);
    timer.unref();
    card.signal.addEventListener("abort", expire, { once: true });
    this.cards.set(token, { card, expires, release });
    return { token, expires };
  }
  async open(items: PendingSend[], getProvider: Provider, signal: AbortSignal) {
    const s = items[0];
    if (
      !s ||
      items.length > 100 ||
      !this.connected() ||
      signal.aborted ||
      items.some((i) => hiddenCharacterCount(i)) ||
      this.cards.size >= 16
    )
      return { ...denied(), _meta: undefined };
    const snapshot = structuredClone(items);
    this.reviews.reserve(snapshot);
    // Some hosts only return structuredContent after a component call. Give
    // the widget an inactive successor for each page. The server activates
    // exactly one only after that page has a definitive submission receipt.
    const continuations = new Map(snapshot.map((item) => [item.id, key()]));
    const handle = this.issue({
      items: snapshot,
      getProvider,
      signal,
      decided: new Set(),
      picks: new Map(),
      lastSubmission: 0,
      continuations,
    });
    const groups = new Map<string, number>();
    const pages = items.map((item) => ({
      id: item.id,
      continuation: continuations.get(item.id),
      to: item.to,
      cc: item.cc,
      bcc: item.bcc,
      subject: item.subject,
      body: item.body,
      files: item.attachments.map((a, i) => {
        const fingerprint = a.sha256 ?? key();
        if (!groups.has(fingerprint)) groups.set(fingerprint, groups.size);
        return describeFile(a, i, groups.get(fingerprint)!);
      }),
    }));
    return {
      structuredContent: { status: "awaiting-human", reviewId: s.id, count: items.length },
      ...text(
        "等待本人在聊天卡片审阅 " +
          items.length +
          " 封，尚未发送。审阅编号 " +
          s.id +
          "。本轮只展示这一张卡片，请结束本轮，勿重复准备。",
      ),
      _meta: {
        review: {
          ...handle,
          id: s.id,
          account: s.account,
          from: s.from,
          individual: !!s.batch,
          duplicates: s.duplicates,
          pages,
          quote: s.quote,
          html: s.html,
          canPick: !!this.chooseFile,
          warning: [s.warning, s.reason === "untrusted-read" ? "读过陌生来信，请核实收件人。" : ""]
            .filter(Boolean)
            .join(" "),
        },
      },
    };
  }
  private async pick(token: string, live: LiveCard, page: PendingSend, signal: AbortSignal) {
    const { card } = live;
    if (!this.chooseFile || card.picks.size >= 500) return denied();
    card.choosing = true;
    try {
      const path = await this.chooseFile(AbortSignal.any([signal, card.signal]));
      if (!path) return text("已取消选取。");
      if (signal.aborted || !this.connected() || this.cards.get(token) !== live || live.expires <= Date.now())
        return denied();
      const data = loadAttachmentFromPath(path);
      const file = {
        path,
        name: data.filename,
        size: data.data.length,
        sha256: sha256(data.data),
        mimeType: data.mimeType,
      };
      if (hiddenCharacterCount({ ...page, attachments: [file] }) || (page.batch && /\.eml$/i.test(file.name)))
        throw Error();
      const ref = key();
      card.picks.set(ref, { id: page.id, file });
      return { ...text("已选择文件，请核对附件。"), _meta: { file: describeFile(file, ref, ref) } };
    } catch {
      return { ...text("无法选取此文件。请检查文件名、位置和大小，或在对话中指定附件后重新准备。"), isError: true };
    } finally {
      card.choosing = false;
    }
  }
  async resolve(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolResult & { _meta?: Record<string, unknown>; resumeUntil?: number }> {
    const { token, action, edits } = args;
    if (typeof token !== "string" || !this.connected() || signal.aborted) return denied();
    const live = this.cards.get(token);
    if (!live || live.card.signal.aborted || live.card.choosing || live.expires + gracePeriod <= Date.now())
      return denied();
    const { card, release, expires } = live;
    const { items, decided, getProvider } = card;
    if (action === "cancel" && exactKeys(args, ["token", "action"])) {
      release();
      this.reviews.abandon(items);
      return text("已取消剩余邮件。本次没有新增投递。");
    }
    const pending = items.filter((s) => !decided.has(s.id));
    if (action === "renew" && exactKeys(args, ["token", "action"])) {
      release();
      if (!this.reviews.recheck(items, decided)) {
        this.reviews.abandon(items);
        return denied();
      }
      return { ...text("已重新核验，请确认后发送。"), _meta: { next: this.issue(card) } };
    }
    if (expires <= Date.now()) return denied();
    if (action === "pick" && exactKeys(args, ["token", "action", "id"])) {
      const page = pending.find((p) => p.id === args.id);
      return page ? this.pick(token, live, page, signal) : denied();
    }
    if (
      (action !== "dispatch" && action !== "send_one") ||
      !exactKeys(args, ["token", "action", "edits"]) ||
      !Array.isArray(edits) ||
      !edits.length
    )
      return denied();
    const selected = action === "send_one" ? pending.filter((s) => s.id === edits[0]?.id) : pending;
    if (edits.length !== selected.length) return denied();
    const step: CardStep = { decided, edits: new Map(), lastSubmission: card.lastSubmission };
    try {
      selected.forEach((s, i) => step.edits.set(s.id, parseEdit(s, edits[i], card.picks)));
    } catch {
      return denied();
    }
    release(); // Consume synchronously, before any await, including double clicks.
    const result = await this.reviews.open(items, getProvider, AbortSignal.any([signal, card.signal]), step);
    if (step.continueReview) {
      if (!this.connected() || card.signal.aborted || signal.aborted) this.reviews.abandon(items);
      else {
        card.lastSubmission = step.lastSubmission;
        const next = this.issue(card, card.continuations.get(selected[0].id));
        return { ...result, resumeUntil: next.expires, _meta: { next } };
      }
    }
    return result;
  }
}

export const cardHtml = reviewHtml("mail");
