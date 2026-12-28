import { join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { type PendingSend, pendingDir, readPendingWithDigest, queueSend, isExpired } from "./pending.js";
import { randomUUID } from "node:crypto";
import { cancelSubmission, readSubmission } from "./submissions.js";
import { deliverReviewed, hiddenCharacterCount } from "./cli.js";
import { checkPrivateCopy, readRecipients, listDigest } from "./batch.js";
import { AccountManager } from "./accounts.js";
import type { MailProvider } from "./providers/interface.js";
import { sha256 } from "./providers/delivery.js";
import { sendsInLastDay } from "./sendlog.js";
import { isTainted } from "./security/taint.js";
import { DEFAULT_DAILY_SEND_LIMIT } from "./security/send-guard.js";
import { activeProfile, type ToolResult } from "./tools/registry.js";

import { AttachmentLimitError } from "./security/attachment-limits.js";
import { preflightFiles, type ReviewedEdit } from "./review-edits.js";
export { desktopHost } from "./review-host.js";

export interface CardStep {
  decided: Set<string>;
  edits: Map<string, ReviewedEdit>;
  privateRecipients?: string[];
  lastSubmission: number;
  continueReview?: boolean;
}

export type Review = (items: PendingSend[], signal: AbortSignal) => Promise<string[] | undefined>;

type GetProvider = (alias: string) => Promise<MailProvider>;
const manifest = (id: string) => {
  if (!/^[0-9a-f]{8}$/.test(id)) throw Error("Invalid review ID");
  return join(pendingDir(), "reviews", id + ".json");
};
const reply = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const freeze = (items: PendingSend[]) =>
  items.map((spec) => ({ spec, digest: sha256(Buffer.from(JSON.stringify(spec, null, 2) + "\n")) }));

function cancelRemaining(frozen: ReturnType<typeof freeze>) {
  for (const { spec, digest } of frozen) {
    try {
      if (readPendingWithDigest(spec.id)?.digest === digest) cancelSubmission(spec, digest);
    } catch {
      // Never overwrite a concurrent decision or discard a changed file.
    }
  }
}

function reviewIds(id: string) {
  const ids: unknown = JSON.parse(readFileSync(manifest(id), "utf8"));
  if (
    !Array.isArray(ids) ||
    ids[0] !== id ||
    ids.length > 100 ||
    !ids.every((key) => typeof key === "string" && /^[0-9a-f]{8}$/.test(key))
  )
    throw Error("Invalid review manifest");
  return ids as string[];
}

export function report(id: string) {
  const ids = reviewIds(id);
  const requested = existsSync(manifest(id) + ".stop");
  return (
    (requested ? "已请求停止剩余投递。已提交的邮件无法撤回。\n" : "") +
    ids
      .map((key, index) => {
        try {
          const s = readSubmission(key);
          if (!s) return `${index + 1}. ${key} 尚未提交`;
          const detail = s.rejectedPositions?.length
            ? " · 拒绝序号 " + s.rejectedPositions.join("、") + "（按 To、Cc、Bcc 排序）"
            : "";
          return `${index + 1}. ${key} SMTP ${s.status} · 接受 ${s.accepted.length} · 拒绝 ${s.rejected.length}${detail} · 归档 ${s.archive} · 草稿清理 ${s.cleanup}`;
        } catch {
          return `${index + 1}. ${key} 回执未知，不得重发`;
        }
      })
      .join("\n") +
    "\n实际收到需另行核实。"
  );
}

export class ChatReviews {
  private readonly running = new Map<string, AbortController>();
  private readonly reserved = new Set<string>();
  constructor(
    private review: Review,
    private connected: () => boolean,
    private pauseMs = 6100,
  ) {}
  reserve(items: PendingSend[]) {
    const id = items[0].id;
    mkdirSync(join(pendingDir(), "reviews"), { recursive: true, mode: 0o700 });
    writeFileSync(manifest(id), JSON.stringify(items.map((s) => s.id)), { flag: "wx", mode: 0o600, flush: true });
    this.reserved.add(id);
  }
  abandon(items: PendingSend[]) {
    if (this.reserved.delete(items[0].id)) cancelRemaining(freeze(items));
  }
  recheck(items: PendingSend[], decided: Set<string>, cancelled = false): boolean {
    try {
      const head = items[0];
      const config = JSON.stringify(new AccountManager().getAccount(head.account));
      const list = head.recipientFile;
      return (
        this.connected() &&
        (cancelled ? !this.reserved.has(head.id) : this.reserved.has(head.id)) &&
        activeProfile() === "full" &&
        !existsSync(manifest(head.id) + ".stop") &&
        head.configDigest === sha256(Buffer.from(config)) &&
        (!list || list.digest === listDigest(readRecipients(list.path))) &&
        JSON.stringify(reviewIds(head.id)) === JSON.stringify(items.map((s) => s.id)) &&
        freeze(items).every(({ spec, digest }) => {
          const receipt = readSubmission(spec.id);
          if (decided.has(spec.id)) return ["accepted", "partial", "rejected"].includes(receipt?.status ?? "");
          if (isExpired(spec)) return false;
          if (!cancelled) return !receipt && readPendingWithDigest(spec.id)?.digest === digest;
          return (
            !readPendingWithDigest(spec.id) &&
            receipt?.id === spec.id &&
            receipt.account === spec.account &&
            receipt.accountId === spec.accountId &&
            receipt.status === "cancelled" &&
            !receipt.accepted.length
          );
        })
      );
    } catch {
      return false;
    }
  }
  // Only the live component has the original snapshot. A receipt, an old
  // review ID or an on-disk request cannot reconstruct a review on its own.
  recreate(items: PendingSend[], decided: Set<string>) {
    if (!this.recheck(items, decided, true)) return;
    const unsent = items.filter((s) => !decided.has(s.id));
    if (!unsent.length) return;
    const fresh: PendingSend[] = [];
    const batchId = randomUUID();
    try {
      for (const [index, { id, createdAt, schemaVersion, batch, ...spec }] of unsent.entries()) {
        fresh.push(queueSend({ ...spec, ...(batch ? { batch: { id: batchId, index, size: unsent.length } } : {}) }));
      }
      this.reserve(fresh);
      return fresh;
    } catch {
      cancelRemaining(freeze(fresh));
      return;
    }
  }
  stop(id: string) {
    this.running.get(id)?.abort();
    // A stop requested in a different chat must also reach the active worker.
    // This marker can only revoke a review, never authorize one.
    reviewIds(id);
    try {
      writeFileSync(manifest(id) + ".stop", "", { flag: "wx", mode: 0o600, flush: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  close() {
    for (const c of this.running.values()) c.abort();
  }
  async open(
    items: PendingSend[],
    getProvider: GetProvider,
    signal: AbortSignal,
    step?: CardStep,
  ): Promise<ToolResult> {
    const head = items[0],
      id = head.id;
    if (this.running.has(id)) return reply("此批邮件正在处理，请查原编号。");
    if (!this.reserved.has(id)) this.reserve(items);
    this.reserved.delete(id);
    const ordered = JSON.stringify(items.map((s) => s.id));
    const control = new AbortController();
    const deadline = Date.now() + 300000;
    const abort = () => control.abort();
    signal.addEventListener("abort", abort, { once: true });
    this.running.set(id, control);
    const live = () => !control.signal.aborted && !signal.aborted && this.connected() && activeProfile() === "full";
    const frozen = freeze(items);
    const outstanding = frozen.filter(({ spec }) => !step?.decided.has(spec.id));
    const selected = outstanding.filter(({ spec }) => !step || step.edits.has(spec.id));
    const signature = () => JSON.stringify(new AccountManager().getAccount(head.account));
    const list = head.recipientFile;
    let started = false;
    let stopped = false;
    let sizeWarning = "";
    try {
      const config = signature();
      const settings = JSON.parse(config);
      const current = () =>
        live() &&
        !existsSync(manifest(id) + ".stop") &&
        readFileSync(manifest(id), "utf8") === ordered &&
        head.configDigest === sha256(Buffer.from(config)) &&
        config === signature() &&
        (!settings.untrustedReadLock ||
          !isTainted(head.account) ||
          (settings.untrustedReadLock === "approval" && head.reason === "untrusted-read")) &&
        (!list || list.digest === listDigest(readRecipients(list.path)));
      if (
        !current() ||
        items.some(
          (s, i) =>
            hiddenCharacterCount(s) ||
            s.account !== head.account ||
            s.batch?.id !== head.batch?.id ||
            (s.batch && (s.batch.index !== i || s.batch.size !== items.length)) ||
            (step?.decided.has(s.id)
              ? !["accepted", "rejected", "partial"].includes(readSubmission(s.id)?.status ?? "")
              : readPendingWithDigest(s.id)?.digest !== frozen[i].digest),
        )
      )
        throw Error("Review mismatch");
      if (!selected.length || (step && selected.length !== step.edits.size)) throw Error("Invalid selection");
      if (selected.length + sendsInLastDay(head.account) > (settings.dailySendLimit ?? DEFAULT_DAILY_SEND_LIMIT))
        return reply("整批超过账号每日限额。未发送。");
      const edits = step?.edits ?? new Map<string, ReviewedEdit>();
      if (!step) {
        const timer = setTimeout(abort, 300000);
        try {
          const bodies = await this.review(structuredClone(items), control.signal);
          if (!bodies || bodies.length !== items.length) return reply("已取消或审阅失效，未发送。");
          items.forEach((s, i) =>
            edits.set(s.id, { subject: s.subject, body: bodies[i], files: s.attachments.map((_, j) => j) }),
          );
        } finally {
          clearTimeout(timer);
        }
      }
      if (!current() || Date.now() >= deadline) return reply("已取消或审阅失效，未发送。");
      const recipients = step?.privateRecipients ?? items.flatMap((s) => s.to);
      const preflight = new Set<string>();
      for (const { spec } of selected) {
        const edit = edits.get(spec.id)!;
        if (
          typeof edit.body !== "string" ||
          edit.body.length > 500000 ||
          hiddenCharacterCount({ ...spec, subject: edit.subject, body: edit.body })
        )
          throw Error("Invalid edit");
        if (head.batch) checkPrivateCopy(recipients, [edit.subject, edit.body]);
        preflightFiles(spec, edit, recipients, preflight);
      }
      const checkedFiles = new Set<string>();
      let lastSubmission = step?.lastSubmission ?? 0;
      for (const { spec, digest } of selected) {
        const wait = lastSubmission + this.pauseMs - Date.now();
        if (wait > 0) await delay(wait, undefined, { signal: control.signal });
        if (!current()) {
          stopped = true;
          break;
        }
        started = true;
        await deliverReviewed(
          spec,
          digest,
          { getProvider, checkedFiles, privateRecipients: head.batch ? recipients : undefined },
          async () => edits.get(spec.id),
          current,
        );
        lastSubmission = Date.now();
        const status = readSubmission(spec.id)?.status;
        if (!status || !["accepted", "partial", "rejected"].includes(status)) {
          stopped = true;
          break;
        }
        if (step) {
          step.lastSubmission = lastSubmission;
          step.decided.add(spec.id);
        }
      }
      if (step && !stopped && step.decided.size < items.length && current()) {
        step.continueReview = true;
        this.reserved.add(id);
      }
    } catch (error) {
      if (error instanceof AttachmentLimitError) sizeWarning = error.message + "\n";
      else if (!started) return reply("审阅未完成或内容已变化。本次没有新增投递，请核对原回执。");
      stopped = true;
    } finally {
      if (!step?.continueReview) cancelRemaining(frozen);
      this.running.delete(id);
      signal.removeEventListener("abort", abort);
    }
    return reply(sizeWarning + (stopped ? "后续投递已停止，勿自动重发。\n" : "") + "审阅编号 " + id + "\n" + report(id));
  }
}
