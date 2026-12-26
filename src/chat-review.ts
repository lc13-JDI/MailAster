import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { type PendingSend, pendingDir, readPendingWithDigest } from "./pending.js";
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

declare const MAILASTER_SEALED_WORKER: boolean | undefined;
const desktop = "/Applications/ChatGPT.app/Contents/";
const codex = desktop + "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const app = desktop + "MacOS/ChatGPT";
function parent(pid: number) {
  const line = execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid=,comm="], {
    encoding: "utf8",
    timeout: 2000,
  }).trim();
  const match = /^(\d+)\s+(.+)$/.exec(line);
  if (!match) throw Error("Unavailable parent");
  return { pid: Number(match[1]), path: match[2] };
}

// The MCP client name and its capabilities are self-reported. Check the actual
// launcher ancestry as well. A terminal, an SDK client or a standalone
// app-server cannot opt in by choosing an initialize payload.
export function desktopHost(): boolean {
  if (process.platform !== "darwin" || typeof MAILASTER_SEALED_WORKER === "undefined" || !MAILASTER_SEALED_WORKER)
    return false;
  try {
    const host = parent(parent(process.ppid).pid);
    if (host.path !== codex) return false;
    let outer = parent(host.pid);
    if (
      outer.path.startsWith(desktop + "Frameworks/Codex Framework.framework/") &&
      outer.path.endsWith("/MacOS/Codex (Aperitif)")
    )
      outer = parent(outer.pid);
    if (outer.path !== app) return false;
    for (const path of [app, codex])
      execFileSync(
        "/usr/bin/codesign",
        ["--verify", '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"', path],
        { timeout: 10000, stdio: "ignore" },
      );
    return true;
  } catch {
    return false;
  }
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
  async open(items: PendingSend[], getProvider: GetProvider, signal: AbortSignal): Promise<ToolResult> {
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
    const signature = () => JSON.stringify(new AccountManager().getAccount(head.account));
    const list = head.recipientFile;
    let started = false;
    let stopped = false;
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
            readPendingWithDigest(s.id)?.digest !== frozen[i].digest,
        )
      )
        throw Error("Review mismatch");
      if (items.length + sendsInLastDay(head.account) > (settings.dailySendLimit ?? DEFAULT_DAILY_SEND_LIMIT))
        return reply("整批超过账号每日限额。未发送。");
      const timer = setTimeout(abort, 300000);
      let edits;
      try {
        edits = await this.review(structuredClone(items), control.signal);
      } finally {
        clearTimeout(timer);
      }
      if (
        !edits ||
        !current() ||
        Date.now() >= deadline ||
        edits.length !== items.length ||
        edits.some((body, i) => typeof body !== "string" || hiddenCharacterCount({ ...items[i], body }))
      ) {
        return reply("已取消或审阅失效，未发送。");
      }
      const recipients = items.flatMap((s) => s.to);
      const checkedFiles = new Set<string>();
      if (head.batch) checkPrivateCopy(recipients, edits);
      for (const [index, { spec, digest }] of frozen.entries()) {
        if (index) await delay(this.pauseMs, undefined, { signal: control.signal });
        if (!current()) break;
        started = true;
        await deliverReviewed(
          spec,
          digest,
          { getProvider, checkedFiles, privateRecipients: head.batch ? recipients : undefined },
          async () => edits[index],
          current,
        );
        if (readSubmission(spec.id)?.status === "unknown") break;
      }
    } catch {
      if (!started) return reply("审阅未完成或内容已变化。未发送，请重新核对。");
      stopped = true;
    } finally {
      cancelRemaining(frozen);
      this.running.delete(id);
      signal.removeEventListener("abort", abort);
    }
    return reply((stopped ? "后续投递已停止，勿自动重发。\n" : "") + "审阅编号 " + id + "\n" + report(id));
  }
}
