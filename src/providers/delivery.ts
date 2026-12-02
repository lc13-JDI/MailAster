import { createHash, randomUUID } from "node:crypto";
import type { Transporter } from "nodemailer";
import { strictAddress } from "./headers.js";
import type { Preset } from "../auth/presets.js";

export type SmtpStatus = "accepted" | "partial" | "rejected" | "unknown";
export interface SmtpResult {
  status: SmtpStatus;
  accepted: string[];
  rejected: string[];
}

export interface PreparedDelivery {
  messageId: string;
  archiveId?: string;
  raw: Buffer;
  envelope: { from: string; to: string[] };
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function prepareDelivery(source: Buffer, from: string, recipients: string[], preset?: Preset): PreparedDelivery {
  const sender = strictAddress(from);
  const addresses = recipients.map(strictAddress);
  if (!sender || !addresses.length || addresses.some((a) => !a)) throw new Error("Invalid sender or recipient in the final SMTP envelope.");
  // Nodemailer sends each LF as CRLF during SMTP DATA. Canonicalize before
  // review so the recipient gets the same MIME bytes used for the digest.
  // latin1 maps each octet directly, including non-UTF-8 content.
  const content = source.toString("latin1").replace(/(?<!\r)\n/g, "\r\n");
  const boundary = content.indexOf("\r\n\r\n");
  if (boundary < 0) throw new Error("Invalid draft MIME headers. Reopen the draft.");
  const fields = content.slice(0, boundary).split(/\r\n(?![ \t])/);
  if (fields.some((f) => /^resent-/i.test(f))) throw new Error("Resent headers require composing a new message for review.");
  for (const name of ["From", "Subject", "To", "Cc", "Bcc"]) {
    if (fields.filter((f) => f.slice(0, f.indexOf(":")).toLowerCase() === name.toLowerCase()).length > 1) {
      throw new Error(`Multiple ${name} headers. Reopen and correct the draft.`);
    }
  }
  const fromHeader = fields.find((f) => /^from:/i.test(f))?.slice(5).replace(/\r?\n[ \t]+/g, " ").trim();
  if (fromHeader && strictAddress(fromHeader) !== sender) throw new Error("The MIME From address differs from the reviewed account identity.");
  const retained = fields.filter((f) => !/^(?:bcc|message-id|x-mailaster-draft-root):|^x-mailaster-delivery-id[ \t]*:/i.test(f));
  if (!fromHeader) {
    if (fields.some((f) => /^from:/i.test(f))) throw new Error("Empty MIME From address.");
    retained.push(`From: ${sender}`);
  }
  const messageId = `<${randomUUID()}@${sender.split("@")[1]}>`;
  retained.push(`Message-ID: ${messageId}`);
  const archiveId = preset === "qq" && sender.endsWith("@qq.com") ? randomUUID() : undefined;
  if (archiveId) retained.push(`X-MailAster-Delivery-ID: ${archiveId}`);
  let message = retained.join("\r\n") + "\r\n\r\n" + content.slice(boundary + 4);
  if (!message.endsWith("\n")) message += message.endsWith("\r") ? "\n" : "\r\n";
  const raw = Buffer.from(message, "latin1");
  return { messageId, archiveId, raw, envelope: { from: sender, to: [...new Set(addresses as string[])] } };
}

export async function sendPrepared(smtp: Transporter, message: PreparedDelivery): Promise<SmtpResult> {
  try {
    const info = await smtp.sendMail({ envelope: message.envelope, messageId: message.messageId, raw: message.raw });
    const accepted = (info.accepted ?? []).map(String);
    const rejected = (info.rejected ?? []).map(String);
    const status = accepted.length ? rejected.length ? "partial" : "accepted" : rejected.length ? "rejected" : "unknown";
    return { status, accepted, rejected };
  } catch (err) {
    const e = err as { responseCode?: number; code?: string; command?: string };
    // A negative SMTP response explicitly rejects the transaction. A lost
    // DATA response provides no evidence either way.
    const refused = (e.responseCode ?? 0) >= 400 || ["EAUTH", "EENVELOPE"].includes(e.code ?? "");
    return { status: refused ? "rejected" : "unknown", accepted: [], rejected: refused ? message.envelope.to : [] };
  }
}
