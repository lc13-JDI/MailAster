import { readFileSync } from "node:fs";
import { decodeImapId } from "./providers/imap-id.js";
import type { ArchiveIdentity } from "./providers/sent-diagnostics.js";
import { reviewDraft } from "./draft-review.js";
import { KeychainAccessError } from "./auth/keychain.js";
import { isDeepStrictEqual } from "node:util";
import { AccountManager, type AccountConfig } from "./accounts.js";
import { createProvider } from "./provider-factory.js";
import { loadAttachments } from "./security/attachment-loader.js";
import { checkOutgoing } from "./security/send-guard.js";
import { stripInvisibleChars } from "./security/sanitize.js";
import { recordSend } from "./sendlog.js";
import { checkDraftRecipients, extractAddress, imapSender } from "./providers/headers.js";
import { buildRawMimeMessage } from "./providers/mime.js";
import { prepareDelivery, sha256, type PreparedDelivery } from "./providers/delivery.js";
import { allRecipients, isExpired, listPending, readPendingWithDigest, type PendingSend } from "./pending.js";
import { acquireAccountSubmission, archivedWire, cancelSubmission, claimSubmission, pruneSubmissionPayload, readSubmission, releaseRejectedDraft, saveSubmission, withRepairLock, type Submission } from "./submissions.js";
import { confirmLocalPresence } from "./local-presence.js";
import { allowsInternalSending } from "./internal-sending.js";
import type { MailProvider } from "./providers/interface.js";

export interface CliDeps {
  confirmPresence?: (review: string) => Promise<boolean>;
  getProvider?: (alias: string, config: AccountConfig, configDir: string) => Promise<MailProvider>;
  print?: (line: string) => void;
  now?: () => number;
  readArchiveCandidate?: () => string;
}

const USAGE = [
  "mailaster                 start the MCP server on stdio",
  "mailaster account add <alias> <qq|fudan|163>  open the local account setup window",
  "mailaster account authorize-upgrade <alias> [--check-only]  allow this installation to use an existing binding",
  "mailaster account check <alias>                check IMAP and SMTP authentication",
  "mailaster account reauth <alias> [preset]      renew local credentials",
  "mailaster account remove <alias>               unlink the local mailbox",
  "mailaster tool <name>     call a MailAster tool with JSON arguments on stdin",
  "mailaster archive-check <id> [--candidate-stdin]  inspect Sent read-only; optional scoped Sent message handle on stdin",
  "mailaster draft-check <alias> <older-id> <newer-id>  compare two stored drafts read-only",
  "mailaster pending         list requests waiting for approval",
  "mailaster show <id>       show the queued version",
  "mailaster approve <id>    review one message and authenticate in macOS",
  "mailaster submit-internal <alias> <id>  submit a request covered by the local three-account policy",
  "mailaster internal-sending enable <alias> <alias> <alias> | disable  manage the local three-account policy",
  "mailaster reject <id>     discard a queued request",
  "mailaster status <id>     show SMTP, filing and cleanup results",
  "mailaster repair <id> [archive|verify-archive|cleanup]  finish IMAP work or verify an existing Sent copy",
].join("\n");

const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function hiddenCharacterCount(spec: PendingSend): number {
  const headers = [spec.account, spec.accountEmail ?? "", spec.from ?? "", ...allRecipients(spec), spec.subject, ...spec.attachments.flatMap((a) => [a.name, a.path])];
  const fields = [...headers, spec.body.replace(/\r\n/g, "\n")];
  return headers.reduce((n, f) => n + (f.match(/[\n\t]/g)?.length ?? 0), 0) +
    fields.reduce((n, f) => n + stripInvisibleChars(f).removed + (f.match(CONTROL_CHARS)?.length ?? 0), 0);
}

function display(text: string): string {
  return stripInvisibleChars(text.replace(/\r\n/g, "\n")).text.replace(CONTROL_CHARS, "?");
}

export function formatPending(spec: PendingSend, now = Date.now(), full = true): string {
  const lines = [
    `${spec.id}  ${display(spec.account)}  ${display(spec.tool)}  queued ${spec.createdAt}${isExpired(spec, now) ? "  EXPIRED" : ""}`,
    `Account: ${display(spec.accountEmail ?? spec.account)}`,
    `From: ${display(spec.from ?? spec.accountEmail ?? "(account default)")}`,
    `To: ${display(spec.to.join(", "))}`,
    `Cc: ${display(spec.cc.join(", "))}`, `Bcc: ${display(spec.bcc.join(", "))}`,
    `Subject: ${display(spec.subject)}`,
  ];
  if (spec.action.kind === "sendDraft") lines.push(`Draft: ${display(spec.action.draftId)}`);
  if (spec.inReplyTo) lines.push(`In-Reply-To: ${display(spec.inReplyTo)}`);
  for (const a of spec.attachments) {
    lines.push(`Attachment: ${display(a.name)} (${a.size} bytes)`);
    if (full && a.path) lines.push(`  ${display(a.path)}`);
    if (full && a.sha256) lines.push(`  SHA-256 ${a.sha256}`);
  }
  if (full) lines.push(spec.html ? "Body (HTML source)" : "Body", "", display(spec.body));
  return lines.join("\n");
}

function formatStatus(s: Submission): string {
  if (s.status === "cancelled") return `Request ${s.id} cancelled. Nothing was sent. Queue a new request to review again.`;
  return `Request ${s.id}. SMTP ${s.status === "not-submitted" ? "not attempted" : s.status}. Message-ID ${s.messageId}. Accepted: ${s.accepted.join(", ") || "—"}. Rejected: ${s.rejected.join(", ") || "—"}. Sent archive: ${s.archive}. Draft cleanup: ${s.cleanup}.` +
    (s.status === "unknown" ? " Check the recipient mailbox. This request cannot be resubmitted." : "") +
    (["accepted", "partial"].includes(s.status) && [s.archive, s.cleanup].includes("pending") ? ` Run mailaster repair ${s.id} for post-processing.` : "");
}

function validateBinding(config: AccountConfig, spec: { accountEmail?: string; accountId?: string }) {
  if ((spec.accountEmail && spec.accountEmail !== config.email) ||
      (spec.accountId && (config.provider !== "imap" || spec.accountId !== config.accountId))) {
    throw new Error("This account binding has changed. Prepare a new request.");
  }
  if (config.readOnly || config.draftsOnly) throw new Error(config.readOnly ? "Account is read-only." : "Account is configured draftsOnly.");
}

function localAttachments(spec: PendingSend) {
  const loaded = loadAttachments(spec.attachments.map((a) => a.path));
  for (const [i, a] of spec.attachments.entries()) {
    const now = loaded![i];
    if (a.size !== now.data.length || a.name !== now.filename || !a.sha256 || a.sha256 !== sha256(now.data)) {
      throw new Error(`Attachment changed since it was queued or has no fingerprint: ${a.name}. Queue the current file again.`);
    }
  }
  return loaded;
}

async function checkedDraft(spec: PendingSend, provider: MailProvider): Promise<Buffer> {
  if (spec.action.kind !== "sendDraft" || !provider.readDraftSource || !provider.getDraftRecipients) {
    throw new Error("The provider cannot submit an immutable draft snapshot. Queue a new message with its contents.");
  }
  const raw = await provider.readDraftSource(spec.action.draftId);
  if (sha256(raw) !== spec.action.fingerprint) throw new Error(`Draft ${spec.action.draftId} changed since it was queued. Reopen the draft.`);
  checkDraftRecipients(raw, spec);
  const set = (list: string[]) => list.map(extractAddress).sort().join(",");
  if (set(await provider.getDraftRecipients(spec.action.draftId)) !== set(allRecipients(spec))) throw new Error("The draft now has different recipients than when it was queued.");
  return raw;
}

type RepairPart = "archive" | "verify-archive" | "cleanup";

function sentArchiveMode(config: AccountConfig): Submission["archiveMode"] {
  if (config.provider !== "imap") return "server";
  if (config.sentArchive) return config.sentArchive;
  return ["qq", "fudan", "163"].includes(config.preset ?? "") ? "server" : "append";
}

async function finishDelivery(state: Submission, provider: MailProvider, part?: RepairPart): Promise<Submission> {
  if (state.status !== "accepted" && state.status !== "partial") return state;
  await withRepairLock(state, async () => {
    state = readSubmission(state.id)!;
    if (part !== "cleanup" && state.archive === "pending" && provider.archiveDelivery) {
      try {
        // Explicit repair of a missing Sent copy can append after checking
        // Message-ID, including on an account that normally files it itself.
        const mode = part === "verify-archive" ? "server" : part === "archive" ? "append" : state.archiveMode;
        if (await provider.archiveDelivery(archivedWire(state), mode)) state.archive = "done";
      } catch { /* A later repair searches Sent for this Message-ID before appending. */ }
      saveSubmission(state);
    }
    if ((!part || part === "cleanup") && state.cleanup === "pending" && state.draftId && provider.removeDraftVersion) {
      try {
        await provider.removeDraftVersion(state.draftId, state.fingerprint);
        state.cleanup = "done";
      } catch { /* A later repair addresses only this scoped UID. */ }
      saveSubmission(state);
    }
    pruneSubmissionPayload(state);
  });
  return state;
}

function requireInternalSending(manager: AccountManager, spec: PendingSend, wire?: PreparedDelivery): void {
  const actionTools = { send: "send_email", reply: "reply_email", sendDraft: "send_draft", forward: undefined };
  if (actionTools[spec.action.kind] !== spec.tool || !allowsInternalSending(manager, spec) || (wire && !allowsInternalSending(manager, {
    ...spec, from: wire.envelope.from, to: wire.envelope.to, cc: [], bcc: [],
  }))) throw new Error("This request is outside the local internal-sending policy.");
}

function internalReceipt(state: Submission, alias: string, print: (line: string) => void): number {
  if (state.account !== alias) throw new Error("Request does not belong to this account.");
  const current = new AccountManager().getAccount(alias);
  if (current.provider !== "imap" || current.accountId !== state.accountId || current.email !== state.accountEmail) {
    throw new Error("Request does not belong to the current account binding.");
  }
  print(JSON.stringify({ id: state.id, status: state.status, acceptedCount: state.accepted.length,
    rejectedCount: state.rejected.length, archive: state.archive, cleanup: state.cleanup }));
  return state.status === "accepted" ? 0 : 1;
}

async function submit(spec: PendingSend, digest: string, deps: CliDeps, print: (line: string) => void, mode: "human" | "internal"): Promise<number> {
  const now = deps.now ?? Date.now;
  if (spec.schemaVersion !== 2) throw new Error("Legacy request. Queue the message again for a version-bound review.");
  if (isExpired(spec, now())) throw new Error("This request has expired.");
  if (hiddenCharacterCount(spec)) throw new Error("The message contains control, bidirectional or zero-width characters. Review and recreate it.");
  const manager = new AccountManager();
  if (mode === "internal") requireInternalSending(manager, spec);
  const config = manager.getAccount(spec.account);
  validateBinding(config, spec);
  if (config.provider === "imap") imapSender(config.email, config.selfAliases, spec.from);
  const provider = await (deps.getProvider ?? createProvider)(spec.account, config, manager.getConfigDir());
  const recipients = allRecipients(spec);
  const guardError = await checkOutgoing({ account: spec.account, config, provider, recipients,
    confirmNewRecipient: true, confirmExternalForward: true, isForward: spec.action.kind === "forward" });
  if (guardError) throw new Error(guardError);
  if (spec.action.kind === "sendDraft") {
    const live = await reviewDraft(provider, spec.action.draftId);
    const queued = {
      from: spec.from, to: spec.to, cc: spec.cc, bcc: spec.bcc, subject: spec.subject, body: spec.body,
      html: !!spec.html, attachments: spec.attachments,
    };
    if (!isDeepStrictEqual(live, queued)) {
      throw new Error("Draft fields changed since it was queued. Reopen the draft.");
    }
  }
  const isDraft = spec.action.kind === "sendDraft";
  const from = spec.from ?? config.email;
  const attachments = isDraft ? undefined : localAttachments(spec);
  const raw = isDraft ? await checkedDraft(spec, provider) : buildRawMimeMessage({
    from, to: spec.to, subject: spec.subject, body: spec.body, cc: spec.cc, bcc: spec.bcc, html: spec.html,
    inReplyTo: spec.inReplyTo, references: spec.references, attachments,
  });
  const wire: PreparedDelivery = prepareDelivery(raw, from, recipients, config.provider === "imap" ? config.preset : undefined);
  if (mode === "internal") {
    requireInternalSending(manager, spec, wire);
  } else {
    const exact = formatPending({ ...spec, from, accountEmail: config.email }, now()) +
      `\n\nMessage-ID: ${wire.messageId}\nMIME SHA-256: ${sha256(wire.raw)}`;
    const review = isDraft ? exact + "\n\nFull MIME source\n" + display(wire.raw.toString("utf8")) : exact;
    if (!await (deps.confirmPresence ?? confirmLocalPresence)(review)) {
      cancelSubmission(spec, digest);
      print("Cancelled. No message was sent. Queue a new request to review again.");
      return 1;
    }
  }
  const release = acquireAccountSubmission(spec.account);
  try {
    if (mode === "internal") {
      const prior = readSubmission(spec.id);
      if (prior) return internalReceipt(prior, spec.account, print);
    }
    if (isExpired(spec, now())) throw new Error("This request expired during review.");
    if (digest !== readPendingWithDigest(spec.id)?.digest) throw new Error("The request changed or disappeared while you were approving.");
    if (isDraft) await checkedDraft(spec, provider);
    else localAttachments(spec);
    if ((mode === "internal" || isDraft) && !provider.submitPrepared) throw new Error("The provider cannot submit the reviewed immutable MIME snapshot.");

    // A second request may have consumed today's remaining allowance while
    // the user was reviewing. Check under the per-account submission lock.
    const cap = await checkOutgoing({ account: spec.account, config, provider, recipients, confirmNewRecipient: true, confirmExternalForward: true });
    if (cap) throw new Error(cap);
    const current = new AccountManager();
    if (JSON.stringify(current.getAccount(spec.account)) !== JSON.stringify(config)) throw new Error("Account settings changed during review.");
    if (mode === "internal") requireInternalSending(current, spec, wire);
    const state = claimSubmission(spec, digest, wire, config.email, sentArchiveMode(config));
    if (provider.submitPrepared) {
      try { Object.assign(state, await provider.submitPrepared(wire)); }
      catch { state.status = "unknown"; }
    } else {
      // Existing API providers compose exclusively from the immutable reviewed fields.
      try {
        state.messageId = await provider.sendMessage(spec.to, spec.subject, spec.body, {
          from, cc: spec.cc.length ? spec.cc : undefined, bcc: spec.bcc.length ? spec.bcc : undefined,
          html: spec.html, attachments,
        });
        state.status = "accepted";
        state.accepted = recipients;
      } catch { state.status = "unknown"; }
      state.archive = "not-applicable";
    }
    if (state.status === "accepted" || state.status === "partial") {
      if (provider.archiveDelivery) state.archive = "pending";
      if (isDraft) state.cleanup = "pending";
    }
    try {
      saveSubmission(state);
    } catch {
      if (mode === "internal") internalReceipt(readSubmission(spec.id)!, spec.account, print);
      else print(formatStatus(state));
      print("The local receipt could not be updated. Check the recipient mailbox before creating another request.");
      return 1;
    }
    if (state.status === "rejected") releaseRejectedDraft(spec);
    if (state.status === "accepted" || state.status === "partial") {
      try { recordSend(spec.account, spec.tool, state.accepted); }
      catch { print("SMTP completed. The local send counter could not be updated."); }
      try { await finishDelivery(state, provider); } catch { /* persistent status supports manual repair */ }
    }
    pruneSubmissionPayload(readSubmission(spec.id)!);
    const receipt = readSubmission(spec.id)!;
    if (mode === "internal") return internalReceipt(receipt, spec.account, print);
    print(formatStatus(receipt));
    return state.status === "accepted" ? 0 : 1;
  } finally {
    release();
  }
}

async function archiveCheck(id: string, withCandidate: boolean, deps: CliDeps, print: (s:string) => void) {
  let provider: MailProvider | undefined;
  let stage = "receipt";
  try {
    const state = readSubmission(id);
    if (!state || state.id !== id || !state.accountId || !["accepted","partial","unknown"].includes(state.status) ||
        !["pending","done","not-applicable"].includes(state.archive) || !/^[a-f0-9]{64}$/.test(state.wireSha256 ?? "")) throw new Error();
    stage = "binding";
    const manager = new AccountManager();
    const config = manager.getAccount(state.account);
    if (config.provider !== "imap" || config.unlinking || config.accountId !== state.accountId || config.email !== state.accountEmail) throw new Error();
    let candidate: string | undefined;
    if (withCandidate) {
      stage = "candidate-handle";
      candidate = (deps.readArchiveCandidate ?? (() => readFileSync(0,"utf8")))().trim();
      if (!/^imap-[a-zA-Z0-9_-]{1,8192}$/.test(candidate)) throw new Error();
      decodeImapId(candidate, state.accountId, false);
    }
    stage = "frozen-wire";
    const expected: ArchiveIdentity = {messageId:state.messageId};
    let frozen = "pruned";
    try {
      const wire = archivedWire(state);
      Object.assign(expected, {raw:wire.raw, archiveId:wire.archiveId});
      frozen = "verified";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || state.archive === "pending") throw e;
    }
    stage = "provider";
    provider = await (deps.getProvider ?? createProvider)(state.account, config, manager.getConfigDir());
    if (!provider.inspectArchive) throw new Error();
    stage = "sent-inspection";
    const report = await provider.inspectArchive(expected,candidate);
    const marker = !state.archiveId ? "none" : frozen === "pruned" ? "receipt-only" :
      report.scan.stage === "identity" ? "unverified" : "frozen";
    print(JSON.stringify({smtp:state.status,receiptArchive:state.archive,frozen,marker,...report}));
    return report.scan.result === "incomplete" ? 1 : 0;
  } catch (error) {
    // IMAP errors can contain server text, account names, folders and raw values.
    print(JSON.stringify({result:"unavailable",stage:error instanceof KeychainAccessError ? error.code : stage}));
    return 1;
  } finally { provider?.close?.(); }
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const print = deps.print ?? ((line: string) => process.stdout.write(line + "\n"));
  const [command, id, part] = argv;
  try {
    if (command === "archive-check") {
      if (!/^[0-9a-f]{8}$/.test(id ?? "") || !(argv.length === 2 || (argv.length === 3 && part === "--candidate-stdin"))) {
        print("Usage: mailaster archive-check <id> [--candidate-stdin]");
        return 2;
      }
      return await archiveCheck(id, Boolean(part), deps, print);
    }
    if (command === "submit-internal") {
      if (argv.length !== 3 || !id || !/^[0-9a-f]{8}$/.test(part)) { print("Usage: mailaster submit-internal <alias> <id>"); return 2; }
      const previous = readSubmission(part);
      if (previous) return internalReceipt(previous, id, print);
      const found = readPendingWithDigest(part);
      if (!found) throw new Error("No pending request with this id.");
      if (found.spec.id !== part || found.spec.account !== id) throw new Error("Request does not belong to this account.");
      return await submit(found.spec, found.digest, deps, print, "internal");
    }
    if (command === "draft-check") {
      if (argv.length !== 4) { print("Usage: mailaster draft-check <alias> <older-id> <newer-id>"); return 2; }
      let provider: MailProvider | undefined;
      try {
        const manager = new AccountManager();
        const config = manager.getAccount(id);
        if (config.provider !== "imap") { print("Draft diagnostics require an IMAP account."); return 1; }
        provider = await (deps.getProvider ?? createProvider)(id, config, manager.getConfigDir());
        if (!provider.checkDraftPair) throw new Error();
        const report = await provider.checkDraftPair(part, argv[3]);
        print(JSON.stringify(report));
        return 0;
      } catch (error) {
        print(error instanceof KeychainAccessError ? error.message : "Draft check unavailable. Check the binding, ordered draft IDs and read-only mailbox access.");
        return 1;
      } finally { provider?.close?.(); }
    }
    if (command === "pending") {
      const list = listPending();
      print(list.length ? list.map((s) => formatPending(s, deps.now?.(), false)).join("\n\n") : "No sends waiting for approval.");
      return 0;
    }
    if (["help", "--help", "-h"].includes(command)) { print(USAGE); return 0; }
    if (!["status", "repair", "reject", "show", "approve"].includes(command)) { print(`Unknown command.\n${USAGE}`); return 2; }
    if (!id) { print(`${command} needs a pending id.\n${USAGE}`); return 2; }
    if (argv.length > 2 && (command !== "repair" || argv.length !== 3 || !["archive", "verify-archive", "cleanup"].includes(part))) { print(USAGE); return 2; }
    if (command === "status" || command === "repair") {
      let state = readSubmission(id);
      if (!state) throw new Error("No submission with this id.");
      if (command === "repair" && ["accepted", "partial"].includes(state.status) && [state.archive, state.cleanup].includes("pending")) {
        const manager = new AccountManager();
        const config = manager.getAccount(state.account);
        validateBinding(config, state);
        const provider = await (deps.getProvider ?? createProvider)(state.account, config, manager.getConfigDir());
        state = await finishDelivery(state, provider, part as RepairPart | undefined);
      }
      print(formatStatus(state));
      if (command === "repair" && ((part !== "cleanup" && state.archive === "pending") || ((!part || part === "cleanup") && state.cleanup === "pending"))) return 1;
      return 0;
    }
    const found = readPendingWithDigest(id);
    if (!found) {
      const state = readSubmission(id);
      print(state ? formatStatus(state) : `No pending send with id ${id}.`);
      return 1;
    }
    if (found.spec.id !== id) throw new Error("Request id mismatch.");
    if (command === "show") { print(formatPending(found.spec, deps.now?.())); return 0; }
    if (command === "reject") {
      cancelSubmission(found.spec, found.digest);
      print(`Rejected ${id}. Nothing was sent.`);
      return 0;
    }
    return await submit(found.spec, found.digest, deps, print, "human");
  } catch (err) {
    print(`MailAster: ${display((err as Error).message)}`);
    return 1;
  }
}
