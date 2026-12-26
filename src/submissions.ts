import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { pendingDir, type PendingSend } from "./pending.js";
import { decodeImapId } from "./providers/imap-id.js";
import type { PreparedDelivery, SmtpResult } from "./providers/delivery.js";

export interface Submission extends Omit<SmtpResult, "status"> {
  status: SmtpResult["status"] | "not-submitted" | "cancelled";
  id: string;
  account: string;
  accountEmail: string;
  accountId?: string;
  messageId: string;
  wireSha256?: string;
  archiveId?: string;
  draftId?: string;
  fingerprint?: string;
  archive: "pending" | "done" | "not-applicable";
  cleanup: "pending" | "done" | "not-applicable";
  archiveMode: "server" | "append";
  rejectedPositions?: number[];
}

function receiptDir(id: string) {
  if (!/^[a-f0-9]{8}$/.test(id)) throw new Error("Invalid pending id");
  return join(dirname(pendingDir()), "submissions", id);
}

export function readSubmission(id: string): Submission | undefined {
  const dir = receiptDir(id);
  if (!existsSync(dir)) return;
  if (!existsSync(join(dir, "status.json"))) throw new Error(`Submission ${id} was interrupted. Check the recipient mailbox before preparing another send.`);
  return JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
}

export function saveSubmission(state: Submission): void {
  const dir = receiptDir(state.id);
  const tmp = join(dir, `status-${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
  renameSync(tmp, join(dir, "status.json"));
}

function draftLock(spec: PendingSend) {
  if (spec.action.kind !== "sendDraft") return;
  const id = spec.action.draftId;
  const owner = spec.accountId ?? spec.account;
  // Search and list_drafts may both identify one UID (imap- and draft-).
  // A persistent decision must cover both ways of opening that same draft.
  const identity = /^(imap|draft)-/.test(id) ? decodeImapId(id, owner, false) : id;
  const hash = createHash("sha256").update(JSON.stringify([owner, identity, spec.action.fingerprint])).digest("hex");
  return join(dirname(receiptDir(spec.id)), `draft-${hash}`);
}

export function releaseRejectedDraft(spec: PendingSend): void {
  const path = draftLock(spec);
  if (path && existsSync(path) && readFileSync(path, "utf8") === spec.id) unlinkSync(path);
}

function takeRequest(spec: PendingSend, expectedDigest: string): string {
  const dir = receiptDir(spec.id);
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error("This request already has a decision. Check its status.");
    throw err;
  }
  const pending = join(pendingDir(), spec.id + ".json");
  const claimed = join(dir, "request.json");
  renameSync(pending, claimed);
  if (createHash("sha256").update(readFileSync(claimed)).digest("hex") !== expectedDigest) {
    throw new Error("The request changed or disappeared while you were approving.");
  }
  return dir;
}

export function cancelSubmission(spec: PendingSend, expectedDigest: string): void {
  takeRequest(spec, expectedDigest);
  const state: Submission = {
    id: spec.id, account: spec.account, accountEmail: spec.accountEmail ?? "", accountId: spec.accountId,
    messageId: "", status: "cancelled", accepted: [], rejected: [],
    archive: "not-applicable", cleanup: "not-applicable", archiveMode: "server",
  };
  saveSubmission(state);
  pruneSubmissionPayload(state);
}

// The atomic mkdir owns this id permanently, even if the process dies while
// waiting for SMTP's final reply. A second id for the same draft version also
// cannot submit until its first transaction has a definite rejection.
export function claimSubmission(spec: PendingSend, expectedDigest: string, wire: PreparedDelivery, accountEmail: string, mode: "server" | "append"): Submission {
  const dir = takeRequest(spec, expectedDigest);
  const draft = spec.action.kind === "sendDraft" ? spec.action : undefined;
  const state: Submission = {
    id: spec.id, account: spec.account, accountEmail, accountId: spec.accountId, messageId: wire.messageId,
    wireSha256: createHash("sha256").update(wire.raw).digest("hex"), archiveId: wire.archiveId,
    draftId: draft?.draftId, fingerprint: draft?.fingerprint, archiveMode: mode, status: "unknown",
    accepted: [], rejected: [], cleanup: "not-applicable", archive: "not-applicable",
  };
  writeFileSync(join(dir, "wire.eml"), wire.raw, { mode: 0o600, flag: "wx", flush: true });
  saveSubmission(state);
  const lock = draftLock(spec);
  if (lock) {
    try {
      writeFileSync(lock, spec.id, { mode: 0o600, flag: "wx", flush: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      state.status = "not-submitted";
      state.cleanup = state.archive = "not-applicable";
      saveSubmission(state);
      pruneSubmissionPayload(state);
      throw new Error(`This draft version already has submission ${readFileSync(lock, "utf8")}. No SMTP attempt was made.`);
    }
  }
  return state;
}

export function archivedWire(state: Submission): PreparedDelivery {
  const raw = readFileSync(join(receiptDir(state.id), "wire.eml"));
  if (createHash("sha256").update(raw).digest("hex") !== state.wireSha256) {
    throw new Error("The saved archive copy differs from the approved MIME. Check the Sent folder.");
  }
  return { raw, messageId: state.messageId, archiveId: state.archiveId, envelope: { from: state.accountEmail, to: [] } };
}

function acquireLocalLock(path: string, busy: string): () => void {
  if (process.platform === "darwin") {
    // shlock claims a PID lock while the process is alive and reclaims stale
    // locks left by a dead process.
    const lock = spawnSync("/usr/bin/shlock", ["-f", path, "-p", String(process.pid)], { stdio: "ignore" });
    if (lock.status !== 0) throw new Error(busy);
    return () => unlinkSync(path);
  }
  // In Linux protocol tests the child and parent share the same open file
  // description. The kernel releases its advisory lock when the parent exits.
  const fd = openSync(path, "a", 0o600);
  const lock = spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
  if (lock.status !== 0) { closeSync(fd); throw new Error(busy); }
  return () => closeSync(fd);
}

export function acquireAccountSubmission(account: string): () => void {
  const hash = createHash("sha256").update(account).digest("hex");
  return acquireLocalLock(join(pendingDir(), `account-${hash}.lock`), "Another request is being submitted for this account. Check its status before approving again.");
}

export async function withRepairLock(state: Submission, action: () => Promise<void>): Promise<void> {
  const release = acquireLocalLock(join(receiptDir(state.id), "repair.lock"), "Post-processing is already running or the local repair lock is unavailable.");
  try { await action(); } finally { release(); }
}

export function pruneSubmissionPayload(state: Submission): void {
  const files = ["request.json"];
  if (state.archive !== "pending") files.push("wire.eml");
  for (const file of files) {
    try { unlinkSync(join(receiptDir(state.id), file)); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}
