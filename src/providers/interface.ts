import type { SearchFilters, SearchPage } from "./search-page.js";
import type { PreparedDelivery, SmtpResult } from "./delivery.js";
import type { ArchiveIdentity, SentArchiveReport } from "./sent-diagnostics.js";
import type { DraftPairReport } from "./draft-diagnostics.js";
/** What the receiving server recorded about a message's origin. Backs the untrusted-read lock. */
export interface SenderAuth {
  /** Authentication-Results header values, topmost (the receiving server's) first. */
  authenticationResults: string[];
}

export interface EmailSummary {
  id: string;
  threadId?: string;
  from: string;
  to: string[];
  subject: string;
  snippet: string;
  date: string;
  /** Sender-supplied Date header, distinct from IMAP INTERNALDATE. */
  headerDate?: string;
  /** IMAP \\Seen at the time of the flags lookup. Omitted if unavailable. */
  isRead?: boolean;
  labels: string[];
  hasAttachments: boolean;
  /** Absent when the provider could not say, which the lock treats as unauthenticated. */
  auth?: SenderAuth;
}

export interface EmailMessage extends EmailSummary {
  /** A draft may have been opened via search rather than a draft-specific handle. */
  isDraft?: boolean;
  /** Observed MIME parts and header presence only. Does not infer the distribution method. */
  structure?: {plain:boolean; html:boolean; embedded:number; inlineImages:number; listId:boolean; resent:boolean};
  /** IMAP INTERNALDATE, expressed in UTC. */
  receivedAt?: string;
  fromAddresses?: string[];
  /** RFC message identifiers carried in the message headers. `id` is the local lookup handle. */
  rfcMessageId?: string;
  inReplyTo?: string;
  references?: string;
  body: string;
  /** True when `body` is the HTML part. Forwarding may explicitly prefer it for inline image positions. */
  bodyIsHtml?: boolean;
  cc: string[];
  bcc: string[];
  replyTo?: string;
  /** Individually parsed mailboxes when the provider supplies a structured Reply-To envelope. */
  replyToAddresses?: string[];
  attachments: AttachmentInfo[];
}

export interface EmailThread {
  id: string;
  subject: string;
  messages: EmailMessage[];
}

export interface AttachmentInfo {
  cid?: string;
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface DraftSummary {
  id: string;
  messageId?: string;
  subject: string;
  to: string[];
  snippet: string;
  updatedAt: string;
}

export interface UnreadCount {
  labelId: string;
  name: string;
  unread: number;
}

export interface ExportedMessage {
  filename: string;
  data: Buffer;
  mimeType: string;
}

/** Resolved outbound attachment, ready to hand to a provider. */
export interface Attachment {
  cid?: string;
  filename: string;
  mimeType: string;
  data: Buffer;
}

export interface Label {
  id: string;
  name: string;
  type: "system" | "user";
}

export interface SendOptions {
  /**
   * Sender address. Must be an address the account is allowed to send as
   * (a Gmail send-as alias, a JMAP identity). Defaults to the account's
   * primary address.
   */
  from?: string;
  cc?: string[];
  bcc?: string[];
  html?: boolean;
  replyTo?: string;
  attachments?: Attachment[];
}

export interface ReplyOptions {
  from?: string;
  replyAll?: boolean;
  cc?: string[];
  bcc?: string[];
  html?: boolean;
  attachments?: Attachment[];
}

export interface ForwardOptions {
  from?: string;
  message?: string;
  html?: boolean;
  attachments?: Attachment[];
}

export interface DraftOptions {
  from?: string;
  cc?: string[];
  bcc?: string[];
  html?: boolean;
  inReplyTo?: string;
  attachments?: Attachment[];
}

export interface ProviderCapabilities {
  threads: boolean;
  filters: boolean;
  templates: boolean;
  signatures: boolean;
  vacation: boolean;
  unsubscribe: boolean;
  attachments: boolean;
  inboxSummary: boolean;
}

export interface DownloadPart { filename: string; mimeType: string; partId: string; messageKey: string }

export interface MailProvider {
  outgoingLimits?(): Promise<import("../security/attachment-limits.js").SendLimits>;
  readonly type: string;
  readonly capabilities: ProviderCapabilities;

  close?(): void;
  searchPage?(filters: SearchFilters): Promise<SearchPage>;
  searchMessages(query: string, maxResults?: number, folder?: string): Promise<EmailSummary[]>;
  findMessageIds(query: string, folder?: string, maxResults?: number): Promise<string[]>;
  readMessage(messageId: string, options?: { preferHtml?: boolean }): Promise<EmailMessage>;
  readSentMessage?(messageId: string): Promise<EmailMessage>;
  readThread(threadId: string): Promise<EmailThread>;
  sendMessage(to: string[], subject: string, body: string, options?: SendOptions): Promise<string>;
  replyToMessage(messageId: string, body: string, options?: ReplyOptions): Promise<string>;
  forwardMessage(messageId: string, to: string[], options?: ForwardOptions): Promise<string>;
  createDraft(to: string[], subject: string, body: string, options?: DraftOptions): Promise<string>;
  updateDraft?(draftId: string, to: string[], subject: string, body: string, options?: DraftOptions): Promise<string>;
  readDraftSource?(draftId: string): Promise<Buffer>;
  checkDraftPair?(olderId: string, newerId: string): Promise<DraftPairReport>;
  removeDraftVersion?(draftId: string, expectedFingerprint?: string): Promise<void>;
  trashMessages(messageIds: string[]): Promise<void>;

  listLabels(): Promise<Label[]>;
  createLabel(name: string): Promise<Label>;
  deleteLabel(labelId: string): Promise<void>;
  modifyLabels(messageId: string, add: string[], remove: string[]): Promise<void>;
  batchModifyLabels(messageIds: string[], add: string[], remove: string[]): Promise<void>;

  streamAttachment?<T>(messageId: string, attachmentId: string, consume: (info: DownloadPart, chunks: AsyncIterable<Buffer>) => Promise<T>, signal?: AbortSignal): Promise<T>;
  downloadAttachment(messageId: string, attachmentId: string, limit?: number): Promise<{ filename: string; data: Buffer; mimeType: string; partId?: string; messageKey?: string }>;
  inboxSummary(): Promise<{ total: number; unread: number; recent: EmailSummary[] }>;

  markRead(messageId: string, read: boolean): Promise<void>;
  starMessage(messageId: string, starred: boolean): Promise<void>;
  archiveMessage(messageId: string): Promise<void>;
  listDrafts(maxResults?: number): Promise<DraftSummary[]>;
  sendDraft(draftId: string): Promise<string>;
  getReplyHeaders?(messageId: string): Promise<{ inReplyTo?: string; references?: string }>;
  submitPrepared?(message: PreparedDelivery): Promise<SmtpResult>;
  inspectArchive?(identity: ArchiveIdentity, candidate?: string): Promise<SentArchiveReport>;
  archiveDelivery?(message: PreparedDelivery, mode: "server" | "append"): Promise<boolean>;
  countUnreadByLabel(): Promise<UnreadCount[]>;
  exportMessage(messageId: string): Promise<ExportedMessage>;
  messagesSince(since: string, folder?: string, maxResults?: number): Promise<EmailSummary[]>;

  /** Whether any message on the account was sent to or received from `address`. Used by the new-recipient check. */
  hasCorrespondedWith?(address: string): Promise<boolean>;
  /** To/Cc/Bcc of an existing draft, so send_draft can run the recipient guards. */
  getDraftRecipients?(draftId: string): Promise<string[]>;
  /** A string that changes whenever the draft's content or recipients change, so a queued send_draft stays bound to what was reviewed. */
  draftFingerprint?(draftId: string): Promise<string>;
}
