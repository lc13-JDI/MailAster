import { AttachmentLimitError, sendLimits } from "./security/attachment-limits.js";
import { ReviewDrop, dropBytes, dropSchema } from "./review-drop.js";
import { reviewHtml, reviewTiming } from "./review-ui.js";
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
  uri: "ui://mailaster/review-v5.html",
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
      action: { enum: ["cancel", "dispatch", "send_one", "pick", "drop", "renew"] },
      drop: dropSchema,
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
  renewals: string[];
  privateRecipients: string[];
  picks: Map<string, PickedFile>;
  drops: ReviewDrop;
  lastSubmission: number;
  choosing?: boolean;
};
type LiveCard = {
  card: Card;
  expires: number;
  release: (preserve?: boolean) => void;
  endReview: () => void;
  ended: boolean;
};
const { lifetime, gracePeriod, recoveryWindow } = reviewTiming;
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
    const release = (preserve = false) => {
      if (preserve) card.drops.interrupt();
      else card.drops.close();
      this.cards.delete(token);
      clearTimeout(timer);
      clearTimeout(discard);
      card.signal.removeEventListener("abort", forget);
    };
    const forget = () => {
      release();
      this.reviews.abandon(card.items);
    };
    // End the real requests at 15 minutes. Keep only a bounded, in-memory
    // option to prepare new IDs. A user cancellation never enters this state.
    const endReview = () => {
      if (live.ended) return;
      live.ended = true;
      if (!this.reviews.recheck(card.items, card.decided)) release();
      this.reviews.abandon(card.items);
    };
    const live = { card, expires, release, endReview, ended: false };
    const timer = setTimeout(endReview, lifetime + gracePeriod);
    const discard = setTimeout(forget, recoveryWindow);
    timer.unref();
    discard.unref();
    card.signal.addEventListener("abort", forget, { once: true });
    this.cards.set(token, live);
    return { token, expires };
  }
  async open(items: PendingSend[], getProvider: Provider, signal: AbortSignal) {
    const s = items[0];
    // Cap retained snapshots without blocking an active review.
    if (this.cards.size >= 16) [...this.cards.values()].find((live) => live.ended)?.release();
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
    // Pre-issue inactive successors for bridges that omit private metadata on
    // component calls. Only the private card sees them, never the status tool.
    const renewals = Array.from({ length: 32 }, key);
    const handle = this.issue({
      items: snapshot,
      getProvider,
      signal,
      decided: new Set(),
      picks: new Map(),
      drops: new ReviewDrop(snapshot.length, s.sendLimits?.attachmentBytes),
      lastSubmission: 0,
      continuations,
      renewals: [...renewals],
      privateRecipients: snapshot.flatMap((item) => item.to),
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
          renewals,
          id: s.id,
          account: s.account,
          from: s.from,
          individual: !!s.batch,
          duplicates: s.duplicates,
          pages,
          quote: s.quote,
          html: s.html,
          canPick: !!this.chooseFile,
          dropBytes,
          limits: s.sendLimits ?? sendLimits(),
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
      const data = loadAttachmentFromPath(path, page.sendLimits?.attachmentBytes);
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
    } catch (error) {
      if (error instanceof AttachmentLimitError) return { ...text(error.message), isError: true };
      return { ...text("无法选取此文件。请检查文件名、位置和大小，或在对话中指定附件后重新准备。"), isError: true };
    } finally {
      card.choosing = false;
    }
  }
  async resolve(
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<
    ToolResult & { _meta?: Record<string, unknown>; resumeUntil?: number; replacementIds?: string[]; received?: number }
  > {
    const { token, action, edits } = args;
    if (typeof token !== "string" || !this.connected() || signal.aborted) return denied();
    const live = this.cards.get(token);
    if (
      !live ||
      live.card.signal.aborted ||
      live.card.choosing ||
      Date.now() >= live.expires - lifetime + recoveryWindow
    )
      return denied();
    if (Date.now() >= live.expires + gracePeriod) live.endReview();
    if (this.cards.get(token) !== live) return denied();
    const { card, release, expires } = live;
    const { items, decided, getProvider } = card;
    if (action === "cancel" && exactKeys(args, ["token", "action"])) {
      release();
      this.reviews.abandon(items);
      return text("已取消剩余邮件。本次没有新增投递。");
    }
    const pending = items.filter((s) => !decided.has(s.id));
    if (action === "renew" && exactKeys(args, ["token", "action"])) {
      if (Date.now() < expires) return denied();
      let replacementIds: string[] | undefined;
      if (live.ended) {
        const fresh = this.reviews.recreate(items, decided);
        if (!fresh) {
          release();
          return denied();
        }
        const ids = new Map(pending.map((p, index) => [p.id, fresh[index].id]));
        for (const [ref, pick] of card.picks) {
          const id = ids.get(pick.id);
          if (id) pick.id = id;
          else card.picks.delete(ref);
        }
        card.continuations = new Map(fresh.map((p, i) => [p.id, card.continuations.get(pending[i].id)!]));
        card.items = fresh;
        decided.clear();
        replacementIds = fresh.map((p) => p.id);
      } else if (!this.reviews.recheck(items, decided)) {
        release();
        this.reviews.abandon(items);
        return denied();
      }
      release(true);
      const next = this.issue(card, card.renewals.shift());
      return {
        ...text(replacementIds ? "已生成新卡片，请重新审阅。" : "已恢复审阅，请确认后发送。"),
        resumeUntil: next.expires,
        replacementIds,
        _meta: { next: { ...next, replacementIds } },
      };
    }
    if (live.ended || expires <= Date.now()) return denied();
    if (action === "drop" && exactKeys(args, ["token", "action", "id", "drop"])) {
      const page = pending.find((p) => p.id === args.id);
      if (!page) return denied();
      try {
        const received = card.drops.accept(args.drop, page.id, !!page.batch, card.picks);
        return { ...text("已接收附件数据。"), received };
      } catch {
        card.drops.interrupt();
        return { ...text("未添加文件。请检查文件名、大小，或点击选择文件。"), isError: true };
      }
    }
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
    const step: CardStep = {
      decided,
      edits: new Map(),
      lastSubmission: card.lastSubmission,
      privateRecipients: card.privateRecipients,
    };
    try {
      selected.forEach((s, i) => step.edits.set(s.id, parseEdit(s, edits[i], card.picks)));
    } catch {
      return denied();
    }
    release(true); // Consume before awaiting a submission, keeping its file data live.
    let continued = false;
    try {
      const result = await this.reviews.open(items, getProvider, AbortSignal.any([signal, card.signal]), step);
      if (step.continueReview) {
        if (!this.connected() || card.signal.aborted || signal.aborted) this.reviews.abandon(items);
        else {
          card.lastSubmission = step.lastSubmission;
          const next = this.issue(card, card.continuations.get(selected[0].id));
          continued = true;
          return { ...result, resumeUntil: next.expires, _meta: { next } };
        }
      }
      return result;
    } finally {
      if (!continued) card.drops.close();
    }
  }
}

export const cardHtml = reviewHtml("mail");
