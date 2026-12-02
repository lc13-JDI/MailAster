export interface ImapMessageId {
  folder: string;
  uid: number;
  uidValidity?: string;
}

function validUid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

export function encodeImapId(account: string, folder: string, validity: string, uid: number, draft: boolean): string {
  if (!validUid(uid) || !validUid(Number(validity))) throw new Error("Mailbox identity unavailable. Reopen the folder.");
  const payload = JSON.stringify([account, folder, validity, uid]);
  return (draft ? "draft-" : "imap-") + Buffer.from(payload).toString("base64url");
}

export function decodeImapId(raw: string, account: string, allowLegacy: boolean): ImapMessageId {
  const versioned = /^(?:imap|draft)-([A-Za-z0-9_-]+)$/.exec(raw);
  if (versioned) {
    let parts: unknown;
    try { parts = JSON.parse(Buffer.from(versioned[1], "base64url").toString("utf8")); } catch { /* invalid handle */ }
    if (Array.isArray(parts) && parts.length === 4) {
      const [owner, folder, validity, uid] = parts;
      if (owner !== account) throw new Error("This message belongs to another account. Search this account again.");
      if (typeof folder === "string" && folder.length && typeof validity === "string" &&
          /^[1-9][0-9]*$/.test(validity) && validUid(Number(validity)) && validUid(uid)) {
        return { folder, uid, uidValidity: validity };
      }
    }
  } else if (allowLegacy) {
    const legacy = /^(?:(.+):)?([1-9][0-9]*)$/.exec(raw);
    if (legacy && validUid(Number(legacy[2]))) return { folder: legacy[1] || "INBOX", uid: Number(legacy[2]) };
  }
  throw new Error("Invalid IMAP message id. Search the folder or list drafts again.");
}
