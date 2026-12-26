import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import type { ImapAccountConfig } from "../accounts.js";
import { listedFolder } from "../providers/imap-folders.js";
import { isIncomingOnly } from "./presets.js";

export interface Credentials { username: string; password: string }

export function imapConnection(config: ImapAccountConfig, creds: Credentials) {
  const imap = new ImapFlow({
    host: config.host, port: config.port, secure: true, tls: { rejectUnauthorized: true },
    auth: { user: creds.username, pass: creds.password }, logger: false, emitLogs: false,
    clientInfo: { name: "MailAster", vendor: "MailAster" },
    connectionTimeout: 15_000, greetingTimeout: 15_000,
  });
  // Protocol errors can contain a copy of the server's response.
  imap.on("error", () => {});
  return imap;
}

export function smtpConnection(config: ImapAccountConfig, creds: Credentials) {
  if (isIncomingOnly(config)) return undefined;
  if (!config.smtpHost || !config.smtpPort) throw new Error("Missing SMTP settings for this mailbox.");
  return nodemailer.createTransport({
    host: config.smtpHost, port: config.smtpPort, secure: config.smtpPort === 465,
    requireTLS: true, tls: { rejectUnauthorized: true }, auth: { user: creds.username, pass: creds.password },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
}

export function connectionFailure(err: unknown): string {
  const e = err as {code?: string; authenticationFailed?: boolean; message?: string};
  if (/CERT|TLS|SELF_SIGNED|ISSUER|ALTNAME/i.test(e.code ?? "") || /certificate/i.test(e.message ?? "")) return "TLS certificate check failed";
  if (e.authenticationFailed || e.code === "EAUTH") return "authentication rejected";
  return "connection or protocol failed";
}

export function probeSucceeded(config: ImapAccountConfig, status: { imap: string; smtp: string }): boolean {
  return status.imap === "ok" && status.smtp === (isIncomingOnly(config) ? "disabled" : "ok");
}

export async function probe(config: ImapAccountConfig, creds: Credentials) {
  const imap = imapConnection(config, creds);
  const smtp = smtpConnection(config, creds);
  let capabilities: string[] = [];
  let folders: string[] = [];
  let folderStatus = "not checked";
  const [incoming, outgoing] = await Promise.all([
    (async () => {
      try {
        await imap.connect();
        capabilities = [...imap.capabilities.keys()];
        try {
          const listed = await imap.list();
          const roles = new Set(listed.filter(f => f.specialUse && !f.flags?.has("\\Noselect")).map(f => f.specialUse!));
          const unresolved: string[] = [];
          for (const role of isIncomingOnly(config) ? [] : ["\\Drafts", "\\Sent", "\\Trash"]) {
            const match = listedFolder(listed, role);
            if (match.status === "found") roles.add(role);
            else {
              roles.delete(role);
              if (role !== "\\Trash") unresolved.push(`${role} ${match.status}`);
            }
          }
          folders = [...roles];
          folderStatus = unresolved.length ? `Unresolved folder roles: ${unresolved.join(", ")}` : "ok";
        } catch { folderStatus = "folder list failed"; }
        return "ok";
      } catch (err) { return connectionFailure(err); }
      finally { imap.close(); }
    })(),
    (async () => {
      if (!smtp) return "disabled";
      try { await smtp.verify(); return "ok"; }
      catch (err) { return connectionFailure(err); }
      finally { smtp.close(); }
    })(),
  ]);
  return { imap: incoming, smtp: outgoing, folderStatus, folders, capabilities };
}
