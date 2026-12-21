import { registerTool } from "./registry.js";
import { formatTriage, jevApiKey, triageMessages } from "../triage/jev.js";
import type { ResponseFence } from "../security/sanitize.js";

function imapMetadata(fence: ResponseFence, headerDate?: string, receivedAt?: string, isRead?: boolean): string[] {
  return [
    `**Sent (Date header):** ${headerDate ? fence.header(headerDate, "date") : "unavailable"}`,
    `**Received (IMAP INTERNALDATE):** ${receivedAt ? fence.header(receivedAt, "received_at") : "unavailable"}`,
    `**Read status:** ${isRead === undefined ? "unknown" : isRead ? "read" : "unread"}`,
  ];
}

registerTool(
  {
    name: "search_emails",
    description: "Search emails in an account. Gmail supports full Gmail search syntax. IMAP searches subject and body. Optional folder parameter scopes the search to a specific label/folder.",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        query: { type: "string", description: "Search query" },
        subject: { type: "string", description: "Decoded IMAP subject contains this text" },
        sender: { type: "string", description: "IMAP sender name or address contains this text" },
        since: { type: "string", description: "Inclusive receipt time, UTC date or ISO time with offset" },
        before: { type: "string", description: "Exclusive receipt time, UTC date or ISO time with offset" },
        cursor: { type: "string", description: "Continue the same IMAP search with the returned cursor" },
        max_results: { type: "integer", minimum: 1, maximum: 100, description: "Max matches per page (default 20)" },
        folder: { type: "string", description: "Optional folder/label to scope the search (IMAP mailbox path, Gmail label name, or JMAP mailbox name/id)" },
      },
      required: ["account"],
    },
  },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const query = (args.query as string | undefined) ?? "";
    const limit = (args.max_results as number | undefined) ?? 20;
    const folder = args.folder as string | undefined;
    if (!provider.searchPage && [args.since, args.before, args.sender, args.subject, args.cursor].some(v => v !== undefined)) {
      throw new Error("Structured search and pagination require an IMAP account.");
    }
    const page = await provider.searchPage?.({
      query, limit, folder, since: args.since as string, before: args.before as string,
      sender: args.sender as string, subject: args.subject as string, cursor: args.cursor as string,
    });
    const results = page?.messages ?? await provider.searchMessages(query, limit, folder);
    const f = ctx.fence;
    const lines = results.map(m => {
      const metadata = page ? "\n" + imapMetadata(f, m.headerDate, m.date, m.isRead).join("\n") : ` (${f.header(m.date, "date")})`;
      return `**${m.id}** | ${f.sender(m)} | ${f.content(m.subject, "subject")}\n  ${f.content(m.snippet)}${metadata}`;
    });
    if (!lines.length) lines.push("No messages found.");
    if (page) {
      lines.push(`Scanned: ${page.scanned} decoded headers${page.uidRange ? " (UID " + page.uidRange.join("–") + ")" : ""}. ${page.headersOnly ? "Server text search unavailable; matched headers only." : ""}`.trim());
      lines.push(`Next cursor: ${page.next ?? "none"}`);
    }
    return { content: [{ type: "text", text: lines.join("\n\n") }] };
  }
);

registerTool(
  {
    name: "read_email",
    description: "Read a message by its MailAster lookup ID. IMAP results include sender and server dates, author addresses, RFC Message-ID and available reply references.",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        message_id: { type: "string", description: "MailAster lookup ID returned by search or the draft tools" },
      },
      required: ["account", "message_id"],
    },
  },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const msg = await provider.readMessage(args.message_id as string);
    const f = ctx.fence;
    const text = [
      `**From:** ${f.sender(msg)}`,
      msg.fromAddresses?.length ? `**From addresses:** ${f.header(msg.fromAddresses.join(", "), "from_addresses")}` : "",
      `**To:** ${f.header(msg.to.join(", "), "to")}`,
      msg.replyTo ? `**Reply-To:** ${f.header(msg.replyTo, "reply_to")}` : "",
      msg.cc.length ? `**Cc:** ${f.header(msg.cc.join(", "), "cc")}` : "",
      msg.bcc?.length ? `**Bcc:** ${f.header(msg.bcc.join(", "), "bcc")}` : "",
      `**Subject:** ${f.content(msg.subject, "subject")}`,
      ...(provider.type === "imap" ? imapMetadata(f, msg.headerDate, msg.receivedAt, msg.isRead) : [`**Date:** ${f.header(msg.date, "date")}`]),
      msg.rfcMessageId ? `**Message-ID:** ${f.header(msg.rfcMessageId, "message_id")}` : "",
      msg.inReplyTo ? `**In-Reply-To:** ${f.header(msg.inReplyTo, "in_reply_to")}` : "",
      msg.references ? `**References:** ${f.header(msg.references, "references")}` : "",
      msg.structure ? `**MIME and header indicators:** plain=${msg.structure.plain} html=${msg.structure.html} message/rfc822=${msg.structure.embedded} inline-images=${msg.structure.inlineImages} list-id=${msg.structure.listId} resent=${msg.structure.resent}` : "",
      msg.attachments.length ? `**Attachments:** ${msg.attachments.map((a) => `${f.header(a.filename, "filename")} (${a.id}) · ${a.size} bytes`).join(", ")}` : "",
      "", f.body(msg.body, msg.bodyIsHtml),
    ].filter(Boolean).join("\n");
    return { content: [{ type: "text", text }] };
  }
);

registerTool(
  {
    name: "read_thread",
    description: "Read an entire email conversation thread (Gmail and JMAP only)",
    inputSchema: {
      type: "object" as const,
      properties: {
        account: { type: "string", description: "Account alias" },
        thread_id: { type: "string", description: "Thread ID" },
      },
      required: ["account", "thread_id"],
    },
  },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const thread = await provider.readThread(args.thread_id as string);
    const f = ctx.fence;
    const text = [
      `**Thread:** ${thread.id} — ${f.content(thread.subject, "subject")}`, `**Messages:** ${thread.messages.length}`, "",
      ...thread.messages.map((m, i) => `--- Message ${i + 1} ---\n**From:** ${f.sender(m)}\n**Date:** ${f.header(m.date, "date")}\n\n${f.body(m.body, m.bodyIsHtml)}`),
    ].join("\n");
    return { content: [{ type: "text", text }] };
  },
  "threads"
);

registerTool(
  {
    name: "inbox_summary",
    description: "Get a summary of recent inbox activity including total and unread counts. When a TypeSafe API key is configured, each recent message is also triaged (needs reply, FYI, newsletter, receipt, notification, suspicious) by the Jev decision model.",
    inputSchema: {
      type: "object" as const,
      properties: { account: { type: "string", description: "Account alias" } },
      required: ["account"],
    },
  },
  async (args, ctx) => {
    const provider = await ctx.getProvider(args.account as string);
    const summary = await provider.inboxSummary();
    const f = ctx.fence;
    const key = jevApiKey();
    const triage = key && summary.recent.length ? await triageMessages(summary.recent, key) : null;
    // Triage labels come from a fixed set in our own code, so they sit outside the fence.
    const recentLines = summary.recent.map((m) => {
      const t = triage?.results.get(m.id);
      return `- ${t ? formatTriage(t) + " " : ""}${f.sender(m)}: ${f.content(m.subject, "subject")} (${f.header(m.date, "date")})`;
    });
    const lines = [`**Total:** ${summary.total}`, `**Unread:** ${summary.unread}`, "", "**Recent:**", ...recentLines];
    if (triage) {
      lines.push("", `Triage by Jev (TypeSafe AI): ${triage.results.size} of ${summary.recent.length} messages classified${triage.failed ? `, ${triage.failed} could not be classified` : ""}.`);
    }
    const text = lines.join("\n");
    return { content: [{ type: "text", text }] };
  }
);
