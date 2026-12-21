import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { escapeHtml } from "../conversation.js";
import { htmlToVisibleText } from "./html-text.js";
import { stripInvisibleChars } from "./sanitize.js";

type Node = DefaultTreeAdapterMap["childNode"];
const tags = new Set(("div p span font br hr wbr b strong i em u s sub sup blockquote pre code center ul ol li " +
  "table thead tbody tfoot tr td th h1 h2 h3 h4 h5 h6 a img").split(" "));
const drop = new Set(["script", "style", "template", "noscript", "iframe", "object", "svg", "math", "title", "textarea", "select", "video", "audio"]);
const empty = new Set(["br", "hr", "wbr", "img"]);

// Only the three fixed, public signature icons. Never pass on a sender-supplied
// query string, arbitrary image URL, tracking pixel, data URL or event handler.
const icon = /^https:\/\/rescdn\.qqmail\.com\/node\/wwqy\/qymng\/style\/images\/sass\/independent\/card_(?:verify_full|more|logo)\.png$/;
const signatureClasses = /^(?:wecomOutCard(?:Wrap)?|wecom_custom_card_[a-z_]+|default_wemail_sig_line|wemail-img-default|mailplugin_quote(?:_[a-z]+)?)$/;

function safeStyle(style: string, tag: string, cls?: string): string {
  const nameCell = tag === "span" && /^wecom_custom_card_(username|position)$/.test(cls ?? "");
  const allowed = style.split(";").filter(declaration => {
    const [key, value] = declaration.toLowerCase().split(":").map(s => s.trim());
    if (!value || !/^[^:]+:[^:]+$/.test(declaration)) return false;
    const v = value.replace(/\s*!important$/, "");
    if (nameCell && ((key === "overflow" && v === "hidden") || (key === "text-overflow" && v === "ellipsis"))) return true;
    if (/^(color|background|background-color)$/.test(key))
      return /^(?:#[a-f0-9]{3,6}|black|navy|maroon|blue|red|gray|rgba?\([\d,. ]+\))$/.test(v);
    if (/^(?:padding|margin)(?:-(?:top|right|bottom|left))?$/.test(key))
      return /^(?:(?:0|[0-9]{1,2}(?:\.\d+)?(?:px|pt))(?:\s+|$)){1,4}$/.test(v);
    if (/^border(?:-left|-bottom)?$/.test(key))
      return /^(?:0|[0-9]px solid (?:#[a-f0-9]{3,8}|rgba?\([\d,. ]+\)))$/.test(v);
    if (key === "font-family" || key === "font")
      return /^[\p{L}\d _'.,-]{1,100}$/u.test(v) && (key === "font-family" || v === "verdana normal 14px");
    if (key === "font-size" || key === "line-height")
      return (tag === "hr" && v === "0") || /^(?:[89]|[1-6]\d)(?:\.\d+)?(?:pt|px)$|^1\d\d%$/.test(v);
    if (key === "width" || key === "height" || key === "max-width")
      return /^(?:img|table|hr|td|span)$/.test(tag) && /^(?:[1-9]\d{0,2}px|100%|auto|0)$/.test(v);
    return /^(?:position:relative|text-align:(?:left|center|right|justify)|vertical-align:middle|font-weight:(?:[1-9]00|normal|bold)|font-style:(?:normal|italic)|border-collapse:collapse|text-decoration:(?:none|underline)|display:(?:inline-block|flex)|word-wrap:break-word|color-scheme:light only|outline:none|cursor:default|white-space:(?:normal|pre-wrap|nowrap))$/.test(key + ":" + v);
  });
  return allowed.join(";") + (allowed.length && style.endsWith(";") ? ";" : "");
}

export function webLines(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\n").map(line =>
    "<div>" + (escapeHtml(line).replace(/ {2,}|^ | $/g, v => "&nbsp;".repeat(v.length)) || "<br>") + "</div>"
  ).join("");
}

// Rebuild an inert subset from parsed nodes. Source tag strings are never copied.
export function quotedHtml(html: string, cids: string[], privateList: boolean) {
  let filtered = false;
  const used = new Set<string>();
  function render(n: Node, depth: number): string {
    if (depth > 100) throw Error("Email nesting too deep.");
    if (n.nodeName === "#text" && "value" in n)
      return escapeHtml(stripInvisibleChars(n.value).text).replace(/\u00a0/g, "&nbsp;");
    if (!("tagName" in n)) return "";
    const tag = n.tagName;
    const attrs = new Map(n.attrs.map(a => [a.name, a.value]));
    const style = attrs.get("style") ?? "";
    if (drop.has(tag) || attrs.has("hidden") || attrs.get("aria-hidden") === "true" ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:[; !]|$)|font-size\s*:\s*0(?:px|pt)|mso-hide\s*:\s*all)/i.test(style)) {
      filtered = true;
      return "";
    }
    const content = () => n.childNodes.map(child => render(child, depth + 1)).join("");
    if (!tags.has(tag)) return content();
    const safe: string[] = [];
    const add = (key: string, value: string) => safe.push(" " + key + '="' + escapeHtml(value) + '"');
    if (tag === "img") {
      const src = attrs.get("src") ?? "";
      if (src.startsWith("cid:") && cids.includes(src.slice(4))) used.add(src.slice(4));
      else if (!icon.test(src)) {
        filtered = true;
        return attrs.get("alt") ? escapeHtml("[image: " + attrs.get("alt") + "]") : "";
      }
      add("src", src);
    }
    for (const [key, value] of attrs) {
      if (stripInvisibleChars(value).removed || /[\u0000-\u001f\u007f]/.test(value)) continue;
      if (key === "style") {
        const kept = safeStyle(value, tag, attrs.get("class"));
        if (kept) add(key, kept);
      } else if (key === "align" && /^(left|right|center)$/.test(value)) add(key, value);
      else if (/^(?:width|height|colspan|rowspan|cellpadding|cellspacing|size)$/.test(key) && /^[1-9]\d{0,2}%?$/.test(value)) add(key, value);
      else if (key === "class" && signatureClasses.test(value)) add(key, value);
      else if (key === "id" && /^(menu_sender|tmpcontent_res)$/.test(value)) add(key, value);
      else if (tag === "a" && key === "href" && /^https?:\/\/[^\s<>"]+$/i.test(value) && !privateList) add(key, value);
      else if (tag === "a" && key === "target" && value === "_blank") add(key, value);
      else if (tag === "img" && key === "alt") add(key, value);
    }
    return "<" + tag + safe.join("") + ">" + (empty.has(tag) ? "" : content() + "</" + tag + ">");
  }
  const fragment = parseFragment(html);
  const body = fragment.childNodes.map(n => render(n, 0)).join("");
  const visible = htmlToVisibleText(body, cids).text;
  return { body, visible, filtered, used };
}
