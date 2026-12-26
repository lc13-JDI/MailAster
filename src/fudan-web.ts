import type { AccountConfig, ImapAccountConfig } from "./accounts.js";
import { composeBody, escapeHtml, redactHistory } from "./conversation.js";
import type { PendingSend } from "./pending.js";
import type { Attachment, EmailMessage } from "./providers/interface.js";
import { imapSender, strictAddress } from "./providers/headers.js";
import { decodeEntities, htmlToVisibleText } from "./security/html-text.js";
import { stripInvisibleChars } from "./security/sanitize.js";
import { quotedHtml, webLines } from "./security/quoted-html.js";

type WebQuote = NonNullable<PendingSend["webQuote"]>;
const marker = "<div><includetail><div>&nbsp;";
const spacer = "</div><div>&nbsp;</div>";
const forwardStart = "<div><font><br></font></div>" + marker;
const headerStart = '<div style="font:Verdana normal 14px;color:#000;">' +
  '<div style="FONT-SIZE: 12px;FONT-FAMILY: Arial Narrow;padding:2px 0 2px 0;">------------------&nbsp;Original&nbsp;------------------</div>' +
  '<div style="FONT-SIZE: 12px;background:#efefef;padding:8px;">';
const historyStart = '</div><div>&nbsp;</div><div style="position:relative;"><div id="tmpcontent_res"></div>';
const end = "</div></div><!--<![endif]--></includetail></div>";

export function isFudan(config?: AccountConfig): config is ImapAccountConfig & {preset:"fudan"} {
  return config?.provider === "imap" && config.preset === "fudan";
}

export function senderName(config: AccountConfig | undefined, requested?: string) {
  if (!isFudan(config) || !config.displayName) return requested;
  const value = imapSender(config.email, config.selfAliases, requested);
  if (strictAddress(value) !== strictAddress(config.email)) return value;
  if (!/^[\p{L}\p{M} .·-]{1,80}$/u.test(config.displayName) || !config.displayName.trim())
    throw Error("Check the local sender display name.");
  return config.displayName.trim() + " <" + config.email + ">";
}

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai", weekday: "short", year: "numeric", month: "short", day: "numeric",
  hour: "2-digit", minute: "2-digit", hour12: true,
});
function webDate(msg: EmailMessage) {
  const ts = Date.parse(msg.date || msg.headerDate || "");
  if (!Number.isFinite(ts)) return msg.headerDate || msg.date;
  const p = Object.fromEntries(dateFormat.formatToParts(ts).map(({type, value}) => [type, value]));
  return p.weekday + ", " + p.month + " " + p.day + ", " + p.year + " " + p.hour + ":" + p.minute + " " + p.dayPeriod;
}

function webAddress(value: string, config: ImapAccountConfig) {
  const address = strictAddress(value);
  if (!address) return escapeHtml(value);
  const display = value.split("<")[0].trim().replace(/^"(.*)"$/, "$1");
  const name = address === strictAddress(config.email) && config.displayName
    ? config.displayName : value.includes("<") ? display : address.split("@")[0];
  return '"' + escapeHtml(name) + '"&lt;' + escapeHtml(address) + "&gt;;";
}

export function fudanQuote(source: EmailMessage, kind: WebQuote["kind"], config: ImapAccountConfig, privateList = false) {
  const conceal = privateList || source.to.length + source.cc.length > 1;
  const addresses = (values: string[]) => values.map(v => webAddress(v, config) + " <wbr>").join("");
  const header = headerStart +
    '<div id="menu_sender"><b>From: </b>&nbsp;' + webAddress(source.from, config) + "</div>" +
    "<div><b>Date: </b>&nbsp;" + escapeHtml(webDate(source)) + "</div>" +
    "<div><b>To: </b>&nbsp;" + (conceal ? "[已隐藏原收件名单]" : addresses(source.to)) + "</div>" +
    "<div>" + (conceal || !source.cc.length ? "" : "<b>Cc: </b>&nbsp;" + addresses(source.cc)) + "</div>" +
    "<div><b>Subject: </b>&nbsp;" + escapeHtml(source.subject) + "</div>" + historyStart;
  const cids = kind === "forward" ? source.attachments.flatMap(a => a.cid ? [a.cid] : []) : [];
  const original = stripInvisibleChars(source.body).text.replace(/\r\n?/g, "\n");
  const visible = source.bodyIsHtml ? htmlToVisibleText(original, cids).text : original;
  const safe = redactHistory(visible, conceal);
  let body = webLines(safe);
  let used = new Set<string>();
  if (source.bodyIsHtml && safe === visible) {
    const parsed = quotedHtml(original, cids, conceal);
    const scrubbed = redactHistory(parsed.visible, conceal);
    // A stylesheet can conceal text even when a node looks safe in isolation.
    // Keep rich layout only if it introduces no previously invisible text.
    const compact = (s: string) => s.replace(/\s/g, "");
    if (scrubbed === parsed.visible && compact(visible) === compact(parsed.visible)) {
      body = parsed.body;
      used = parsed.used;
    } else if (scrubbed !== parsed.visible) {
      body = webLines(scrubbed);
    }
  }
  for (const [index, cid] of cids.entries()) {
    if (used.has(cid)) continue;
    const tag = '<img src="cid:' + escapeHtml(cid) + '" style="max-width:100%;height:auto">';
    const placeholder = "【内嵌图片 " + (index + 1) + "】";
    body = body.includes(placeholder) ? body.replace(placeholder, () => tag) : body + tag;
  }
  const tail = stripInvisibleChars(header + body + end).text;
  return { quote: htmlToVisibleText(tail, cids).text, webQuote: {kind, tail} };
}

export function composeReviewed(body: string, quote: string | undefined, html: boolean, files: Attachment[] | undefined, web?: WebQuote) {
  if (!web) return composeBody(body, quote, html, files);
  const intro = web.kind === "reply"
    ? (html ? body : webLines(body)) + marker
    : forwardStart + (html ? body : escapeHtml(body).replace(/\r\n?|\n/g, "<br>"));
  return { body: intro + spacer + web.tail, html: true };
}

// Reuse text only, never the original MIME, routing, attachments or executable markup.
export function previousReply(sent: EmailMessage, original: EmailMessage, mailbox: string, to: string[]) {
  const reject = () => { throw Error("Choose a simple sent reply to this same message and sole recipient."); };
  if (!sent.bodyIsHtml || !original.rfcMessageId || !sent.inReplyTo ||
      sent.inReplyTo.replace(/^<|>$/g, "") !== original.rfcMessageId.replace(/^<|>$/g, "") ||
      strictAddress(sent.from) !== strictAddress(mailbox) || sent.fromAddresses?.length !== 1 ||
      sent.to.length !== 1 || to.length !== 1 || !strictAddress(to[0]) || strictAddress(sent.to[0]) !== strictAddress(to[0]) ||
      sent.cc.length || sent.bcc.length || sent.attachments.length || /[\r\n]/.test(sent.subject)) return reject();
  const start = sent.body.indexOf(marker + spacer + headerStart);
  if (start < 0) return reject();
  const intro = sent.body.slice(0, start);
  const body = readLines(intro);
  if (body === undefined) return reject();
  // An archived To display name can be the numeric login even when the
  // original Reply-To has a full name. Preserve the original reply target.
  return { body, subject: sent.subject };
}

export function webReplySubject(subject: string): string {
  const base = subject.replace(/^(?:(?:回复|答复|re)\s*[:：]\s*(?=(?:回复|答复|re)\s*[:：]))+/i, "");
  if (/^re:/i.test(base)) return base;
  const text = base.replace(/^(?:回复|答复|re)\s*[:：]\s*/i, "");
  return text ? "Re: " + text : "Re:";
}

function readLines(intro: string) {
  const lines = [...intro.matchAll(/<div>([^<]*|<br>)<\/div>/g)];
  if (!lines.length || lines.map(m => m[0]).join("") !== intro) return undefined;
  return lines.map(m => m[1] === "<br>" ? "" : decodeEntities(m[1])).join("\n");
}

// The server copy is untrusted, including drafts created on another device.
// Recover only simple introductions, then rebuild the quoted HTML from safe nodes.
export function splitWebDraft(msg: EmailMessage) {
  if (!msg.bodyIsHtml) return;
  const html = msg.body.replace(/\r\n?/g, "\n").trimEnd();
  const forward = html.startsWith(forwardStart);
  const head = html.indexOf(spacer + headerStart);
  if (head < 0 || !html.endsWith(end)) return;
  const intro = html.slice(0, head);
  let body: string | undefined;
  if (forward) {
    const text = intro.slice(forwardStart.length).replace(/<br>/g, "\n");
    if (text.includes("<")) return;
    body = decodeEntities(text);
  } else if (intro.endsWith(marker)) {
    body = readLines(intro.slice(0, -marker.length));
  }
  if (body === undefined) return;
  const cids = msg.attachments.flatMap(a => a.cid ? [a.cid] : []);
  const tail = html.slice(head + spacer.length, -end.length) + "</div></div>";
  const clean = quotedHtml(tail, cids, false);
  const quote = clean.visible;
  if (redactHistory(quote, false) !== quote || !clean.body.startsWith(headerStart)) return;
  const webQuote: WebQuote = {kind: forward ? "forward" : "reply", tail: clean.body + end.slice("</div></div>".length)};
  return { body, quote, webQuote, html: false };
}
