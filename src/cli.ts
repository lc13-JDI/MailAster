import { checkedLocalFile, type ReviewedEdit } from "./review-edits.js";
import { checkPrivateCopy } from "./batch.js";
import { composeReviewed, isFudan, senderName } from "./fudan-web.js";
import { sourceFiles } from "./conversation.js";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { decodeImapId } from "./providers/imap-id.js";
import type { ArchiveIdentity } from "./providers/sent-diagnostics.js";
import { reviewDraft } from "./draft-review.js";
import { KeychainAccessError } from "./auth/keychain.js";
import { isIncomingOnly, presetChoices } from "./auth/presets.js";
import { isDeepStrictEqual } from "node:util";
import { AccountManager, type AccountConfig } from "./accounts.js";
import { createProvider } from "./provider-factory.js";
import { AttachmentLimitError, DEFAULT_SEND_BYTES } from "./security/attachment-limits.js";
import { loadAttachments } from "./security/attachment-loader.js";
import { checkOutgoing } from "./security/send-guard.js";
import { htmlToVisibleText } from "./security/html-text.js";
import { stripInvisibleChars } from "./security/sanitize.js";
import { recordSend } from "./sendlog.js";
import { checkDraftRecipients, extractAddress, imapSender } from "./providers/headers.js";
import { buildRawMimeMessage } from "./providers/mime.js";
import { prepareDelivery, sha256, type PreparedDelivery } from "./providers/delivery.js";
import { allRecipients, isExpired, listPending, readPendingWithDigest, type PendingSend } from "./pending.js";
import { acquireAccountSubmission, archivedWire, cancelSubmission, claimSubmission, pruneSubmissionPayload, readSubmission, releaseRejectedDraft, saveSubmission, withRepairLock, type Submission } from "./submissions.js";
import type { MailProvider } from "./providers/interface.js";

export interface CliDeps {
  privateRecipients?:string[];
  checkedFiles?: Set<string>;
  getProvider?: (alias: string, config: AccountConfig, configDir: string) => Promise<MailProvider>;
  print?: (line: string) => void;
  now?: () => number;
  readArchiveCandidate?: () => string;
  readMessageHandle?: () => string;
}

const USAGE = [
  "mailaster                 start the MCP server on stdio",
  `mailaster account add <alias> ${presetChoices}  open the local account setup window`,
  "  fudan = @m.fudan.edu.cn, fudan-mail = @fudan.edu.cn (IMAP only)",
  "mailaster account authorize-upgrade <alias> [--check-only]  allow this installation to use an existing binding",
  "mailaster account check <alias>                check IMAP and, when enabled, SMTP authentication",
  "mailaster account reauth <alias> [preset]      renew local credentials",
  "mailaster account remove <alias>               unlink the local mailbox",
  "mailaster tool <name>     call a MailAster tool with JSON arguments on stdin",
  "mailaster html-source <alias> <new-file.txt>  save one decoded HTML part privately. IMAP handle on stdin",
  "mailaster archive-check <id> [--candidate-stdin]  inspect Sent read-only; optional scoped Sent message handle on stdin",
  "mailaster draft-check <alias> <older-id> <newer-id>  compare two stored drafts read-only",
  "mailaster pending         list requests waiting for approval",
  "mailaster show <id>       show the queued version",
  "mailaster reject <id>     discard a queued request",
  "mailaster status <id>     show SMTP, filing and cleanup results",
  "mailaster repair <id> [archive|verify-archive|cleanup]  finish IMAP work or verify an existing Sent copy",
].join("\n");

const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function hiddenCharacterCount(spec: PendingSend): number {
  const headers = [spec.account, spec.accountEmail ?? "", spec.from ?? "", ...allRecipients(spec), spec.subject, ...spec.attachments.flatMap((a) => [a.name, a.path])];
  const fields = [...headers, (spec.body+(spec.quote??"")).replace(/\r\n/g, "\n")];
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
  if (full) lines.push(spec.html ? "Body (HTML source)" : "Body", "", display(spec.body), ...(spec.quote?["",display(spec.quote)]:[]));
  return lines.join("\n");
}

function formatStatus(s: Submission): string {
  if (s.status === "cancelled") return `Request ${s.id} cancelled. Nothing was sent. Queue a new request to review again.`;
  return `Request ${s.id}. SMTP ${s.status === "not-submitted" ? "not attempted" : s.status}. Message-ID ${s.messageId}. Accepted: ${s.accepted.join(", ") || "—"}. Rejected: ${s.rejected.join(", ") || "—"}. Sent archive: ${s.archive}. Draft cleanup: ${s.cleanup}.` +
    (s.status === "unknown" ? " Check the recipient mailbox. This request cannot be resubmitted." : "") +
    (["accepted", "partial"].includes(s.status) && [s.archive, s.cleanup].includes("pending") ? ` Run mailaster repair ${s.id} for post-processing.` : "");
}

function validateBinding(config: AccountConfig, spec: { accountEmail?: string; accountId?: string }) {
  if (isIncomingOnly(config)) throw new Error("This mailbox supports incoming mail only.");
  if ((spec.accountEmail && spec.accountEmail !== config.email) ||
      (spec.accountId && (config.provider !== "imap" || spec.accountId !== config.accountId))) {
    throw new Error("This account binding has changed. Prepare a new request.");
  }
  if (config.readOnly || config.draftsOnly) throw new Error(config.readOnly ? "Account is read-only." : "Account is configured draftsOnly.");
}

function localAttachments(spec: PendingSend) {
  const local = spec.attachments.filter(a=>!a.part);
  const loaded = loadAttachments(local.map((a) => a.path), spec.sendLimits?.attachmentBytes);
  for (const [i, a] of local.entries()) {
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

// Called only with a live session's snapshot. No CLI route accepts a review or a delivery ID.
export async function deliverReviewed(spec: PendingSend, digest: string, deps: CliDeps,
  review: (snapshot: PendingSend) => Promise<string | ReviewedEdit | undefined>, active: () => boolean): Promise<number> {
  const print = deps.print ?? (() => {});
  const now = deps.now ?? Date.now;
  if (spec.schemaVersion !== 2) throw new Error("Legacy request. Queue the message again for a version-bound review.");
  if (isExpired(spec, now())) throw new Error("This request has expired.");
  if (hiddenCharacterCount(spec)) throw new Error("The message contains control, bidirectional or zero-width characters. Review and recreate it.");
  const manager = new AccountManager();
  const config = manager.getAccount(spec.account);
  validateBinding(config, spec);
  if (config.provider === "imap") imapSender(config.email, config.selfAliases, spec.from);
  const provider = await (deps.getProvider ?? createProvider)(spec.account, config, manager.getConfigDir());
  const limit = spec.sendLimits?.attachmentBytes ?? DEFAULT_SEND_BYTES;
  const recipients = allRecipients(spec);
  const guardError = await checkOutgoing({ account: spec.account, config, provider, recipients,
    confirmNewRecipient: true, confirmExternalForward: true, isForward: spec.action.kind === "forward" });
  if (guardError) throw new Error(guardError);
  if (spec.action.kind === "sendDraft") {
    const live = await reviewDraft(provider, spec.action.draftId, isFudan(config), limit);
    live.from = senderName(config, live.from);
    const queued = {
      from: spec.from, to: spec.to, cc: spec.cc, bcc: spec.bcc, subject: spec.subject, body: spec.body,
      html: !!spec.html, attachments: spec.attachments, ...(spec.quote ? {quote:spec.quote} : {}), ...(spec.webQuote ? {webQuote:spec.webQuote} : {}),
    };
    if (!isDeepStrictEqual(live, {...queued,inReplyTo:spec.inReplyTo,references:spec.references})) {
      throw new Error("Draft fields changed since it was queued. Reopen the draft.");
    }
  }
  const isDraft = spec.action.kind === "sendDraft";
  const from = spec.from ?? config.email;
  let attachments = isDraft ? undefined : localAttachments(spec);
  if (spec.action.kind === "forward" && spec.attachments.some(a=>a.part)) {
    const source = await provider.readMessage(spec.action.messageId);
    const remote = await sourceFiles(provider,source,attachments?.reduce((n,f)=>n+f.data.length,0),limit);
    const expected = spec.attachments.filter(a=>a.part);
    if (JSON.stringify(remote.specs)!==JSON.stringify(expected)) throw Error("Original attachments changed. Review again.");
    attachments = [...(attachments??[]), ...remote.files];
  }
  if (isDraft) await checkedDraft(spec, provider);
  const edited = await review(structuredClone(spec));
  if (edited === undefined) {
    cancelSubmission(spec, digest);
    print("Cancelled. No message was sent.");
    return 1;
  }
  if (!active() || (typeof edited === "string" ? edited : edited.body).length > 500000) throw Error("Review expired or disconnected.");
  spec = typeof edited === "string" ? { ...spec, body: edited } : { ...spec, subject:edited.subject, body:edited.body };
  if (hiddenCharacterCount(spec)) throw Error("Edited body contains hidden characters.");
  if (spec.action.kind==="sendDraft") {
    const source = await provider.readMessage(spec.action.draftId);
    const remote = await sourceFiles(provider,source,0,limit);
    if (remote.specs.length !== spec.attachments.length || remote.specs.some((a,i)=>a.sha256!==spec.attachments[i].sha256 || a.name!==spec.attachments[i].name || a.mimeType!==spec.attachments[i].mimeType || a.cid!==spec.attachments[i].cid))
      throw Error("Draft attachments changed. Review again.");
    attachments = remote.files;
  }
  // Verify the original draft and forward before applying the selection.
  // Original MIME parts and user-picked files must stay in the displayed order.
  if (typeof edited !== "string") {
    const originals = attachments ?? [];
    attachments = edited.files.map(ref => {
      if (typeof ref !== "number") return checkedLocalFile(ref, limit);
      if (!originals[ref]) throw Error("Original attachment unavailable");
      return originals[ref];
    });
  }
  const liveLimits = await provider.outgoingLimits?.();
  const budget = Math.min(limit, liveLimits?.attachmentBytes ?? limit);
  if ((attachments ?? []).reduce((n, a) => n + a.data.length, 0) > budget) throw new AttachmentLimitError(budget);
  const composed = composeReviewed(spec.body,spec.quote,!!spec.html,attachments,spec.webQuote);
  const raw = buildRawMimeMessage({
    from, to: spec.to, subject: spec.subject, ...composed,
    alternativeText: spec.webQuote ? [spec.html ? htmlToVisibleText(spec.body).text : spec.body, spec.quote].join("\n\n") : undefined, cc: spec.cc, bcc: spec.bcc,
    inReplyTo: spec.inReplyTo, references: spec.references, attachments,
  });
  if (deps.privateRecipients) {
    checkPrivateCopy(deps.privateRecipients,[composed.body,spec.subject]);
    for(const file of attachments??[]){
      checkPrivateCopy(deps.privateRecipients,[file.filename,file.cid??""]);
      const key=sha256(file.data);
      if(deps.checkedFiles?.has(key))continue;
      checkPrivateCopy(deps.privateRecipients,[file.data]);
      deps.checkedFiles?.add(key);
    }
  }
  const wire: PreparedDelivery = prepareDelivery(raw, from, recipients, config.provider === "imap" ? config.preset : undefined);
  const messageLimit = Math.min(spec.sendLimits?.messageBytes ?? Infinity, liveLimits?.messageBytes ?? Infinity);
  if (wire.raw.length > messageLimit) throw new AttachmentLimitError(messageLimit, true);
  const release = acquireAccountSubmission(spec.account);
  try {
    if (isExpired(spec, now())) throw new Error("This request expired during review.");
    if (digest !== readPendingWithDigest(spec.id)?.digest) throw new Error("The request changed or disappeared while you were approving.");
    if (isDraft) await checkedDraft(spec, provider);
    else localAttachments(spec);
    if (typeof edited !== "string") {
      for (const ref of edited.files) if (typeof ref !== "number") checkedLocalFile(ref, limit);
    }
    if (spec.action.kind === "forward" && spec.action.sourceDraftFingerprint) {
      const live = await provider.draftFingerprint?.(spec.action.messageId);
      if (live !== spec.action.sourceDraftFingerprint) throw Error("Forwarded draft changed. Reopen it before forwarding.");
    }
    if (isDraft && !provider.submitPrepared) throw new Error("The provider cannot submit the reviewed immutable MIME snapshot.");

    // A second request may have consumed today's remaining allowance while
    // the user was reviewing. Check under the per-account submission lock.
    const cap = await checkOutgoing({ account: spec.account, config, provider, recipients, confirmNewRecipient: true, confirmExternalForward: true });
    if (cap) throw new Error(cap);
    const current = new AccountManager();
    if (JSON.stringify(current.getAccount(spec.account)) !== JSON.stringify(config)) throw new Error("Account settings changed during review.");
    if (!active()) throw Error("Review expired or disconnected.");
    const state = claimSubmission(spec, digest, wire, config.email, sentArchiveMode(config));
    if (provider.submitPrepared) {
      try { Object.assign(state, await provider.submitPrepared(wire)); }
      catch { state.status = "unknown"; }
    } else {
      // Existing API providers compose exclusively from the immutable reviewed fields.
      try {
        state.messageId = await provider.sendMessage(spec.to, spec.subject, composed.body, {
          from, cc: spec.cc.length ? spec.cc : undefined, bcc: spec.bcc.length ? spec.bcc : undefined,
          html: composed.html, attachments,
        });
        state.status = "accepted";
        state.accepted = recipients;
      } catch { state.status = "unknown"; }
      state.archive = "not-applicable";
    }
    if (state.status === "partial") {
      const refused = new Set(state.rejected.map(extractAddress));
      state.rejectedPositions = recipients.flatMap((address, index) =>
        refused.has(extractAddress(address)) ? [index + 1] : []);
    }
    if (state.status === "accepted" || state.status === "partial") {
      if (provider.archiveDelivery) state.archive = "pending";
      if (isDraft) state.cleanup = "pending";
    }
    try {
      saveSubmission(state);
    } catch {
      print(formatStatus(state));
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
    if (command === "html-source") {
      if (argv.length !== 3 || !part.endsWith(".txt")) { print(USAGE); return 2; }
      let provider: MailProvider | undefined;
      try {
        const file = resolve(part);
        const dir = dirname(file);
        const st = statSync(dir);
        if (realpathSync(dir) !== dir || st.uid !== process.getuid?.() || (st.mode & 0o077)) {
          print("Choose a private, owner-only directory without symlinks.");
          return 1;
        }
        const manager = new AccountManager();
        const config = manager.getAccount(id);
        if (config.provider !== "imap" || !config.accountId) throw Error();
        const handle = (deps.readMessageHandle?.() ?? readFileSync(0, "utf8")).trim();
        decodeImapId(handle, config.accountId, false);
        provider = await (deps.getProvider ?? createProvider)(id, config, manager.getConfigDir());
        const msg = await provider.readMessage(handle, { preferHtml: true });
        if (!msg.bodyIsHtml) { print("No HTML part."); return 1; }
        writeFileSync(file, msg.body, { mode: 0o600, flag: "wx", flush: true });
        print("Saved untrusted HTML as text. Do not execute it or load external resources.");
        return 0;
      } catch {
        print("HTML source unavailable. Check the binding, message handle and new file path.");
        return 1;
      } finally { provider?.close?.(); }
    }
    if (command === "archive-check") {
      if (!/^[0-9a-f]{8}$/.test(id ?? "") || !(argv.length === 2 || (argv.length === 3 && part === "--candidate-stdin"))) {
        print("Usage: mailaster archive-check <id> [--candidate-stdin]");
        return 2;
      }
      return await archiveCheck(id, Boolean(part), deps, print);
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
    if (!["status", "repair", "reject", "show"].includes(command)) { print(`Unknown command.\n${USAGE}`); return 2; }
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
    return 2;
  } catch (err) {
    print(`MailAster: ${display((err as Error).message)}`);
    return 1;
  }
}
