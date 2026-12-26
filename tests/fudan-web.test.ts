import { expect, it } from "vitest";
import { composeReviewed, fudanQuote, previousReply, senderName, splitWebDraft, webReplySubject } from "../src/fudan-web.js";
import type { EmailMessage } from "../src/providers/interface.js";
import type { ImapAccountConfig } from "../src/accounts.js";
import { buildRawMimeMessage } from "../src/providers/mime.js";
import { prepareDelivery } from "../src/providers/delivery.js";

const config = {provider:"imap", preset:"fudan", email:"campus@example.org", displayName:"何小云"} as ImapAccountConfig;
const original = {
  from: "陈同学 <friend@example.net>", to: ["campus <campus@example.org>"], cc: [], bcc:["hidden@example.org"],
  subject:"会议 & 报告", date:"2025-07-02T05:12:00Z", bodyIsHtml:true, rfcMessageId:"<parent@example.net>",
  body:"<div>你好</div><div><br></div><div>明天见</div><sign><table><tr><td>签名</td></tr></table></sign>",
  attachments:[],
} as unknown as EmailMessage;
const make = (kind:"reply"|"forward", intro:string, msg=original) => {
  const { quote,webQuote } = fudanQuote(msg,kind,config);
  return composeReviewed(intro,quote,false,[],webQuote).body;
};

it("uses the same web quote after the two different introduction placements", () => {
  const reply=make("reply","第一行\n\n<安全>");
  const forward=make("forward","请核对");
  expect(reply).toContain("<div>第一行</div><div><br></div><div>&lt;安全&gt;</div><div><includetail><div>&nbsp;</div><div>&nbsp;</div>");
  expect(forward).toContain("<div><font><br></font></div><div><includetail><div>&nbsp;请核对</div><div>&nbsp;</div>");
  expect(reply.slice(reply.indexOf("<div style="))).toBe(forward.slice(forward.indexOf("<div style=")));
  expect(reply).toContain("Arial Narrow;padding:2px 0 2px 0;");
  expect(reply).toContain("background:#efefef;padding:8px;");
  expect(reply).toContain('<div id="menu_sender"><b>From: </b>&nbsp;"陈同学"&lt;friend@example.net&gt;;</div>');
  expect(reply).toContain('<div><b>Date: </b>&nbsp;Wed, Jul 2, 2025 01:12 PM</div>');
  expect(reply).toContain('<div><b>To: </b>&nbsp;"何小云"&lt;campus@example.org&gt;; <wbr></div>');
  expect(reply).toContain('<div><b>Subject: </b>&nbsp;会议 &amp; 报告</div>');
  expect(reply).toContain("<div>你好</div><div><br></div><div>明天见</div><table>");
  expect(reply).not.toMatch(/<sign|hidden@|<pre|&gt; 明天见/);
});

it("keeps both levels without stacking client-specific subject prefixes", () => {
  const first = make("reply","第一次");
  const second = make("reply","第二次",{...original,body:first});
  expect(second.match(/&nbsp;Original&nbsp;/g)).toHaveLength(2);
  expect(second.match(/<includetail>/g)).toHaveLength(1);
  expect(second).toContain("第一次");
  expect(webReplySubject("回复：Re:课程")).toBe("Re:课程");
  expect(webReplySubject("")).toBe("Re:");
});

it.each(["reply","forward"] as const)("reopens the %s draft without making history editable", kind=>{
  const body=make(kind,"原话\n\n保留");
  const split=splitWebDraft({...original,body})!;
  expect(split.body).toBe("原话\n\n保留");
  const changed=composeReviewed("修改后",split.quote,false,[],split.webQuote);
  expect(changed.body).not.toContain("原话");
  expect(changed.body).toContain("修改后");
  expect(changed.body).toContain("明天见");
  expect(changed.body.match(/&nbsp;Original&nbsp;/g)).toHaveLength(1);
});

it("omits active content, hidden elements, arbitrary remote images, tracking suffixes and CSS",()=>{
  const body = '<div onmouseover="x()">可见</div><script>private</script><span hidden>private</span>' +
    '<div style="display:none">private</div><a href="javascript:bad">文本</a><img src="https://example.net/track">' +
    '<img src="https://rescdn.qqmail.com/node/wwqy/qymng/style/images/sass/independent/card_logo.png?track">' +
    '<div style="background:url(https://example.net/track);padding-left:5px;">末行</div>';
  const out=make("reply","测试",{...original,body});
  expect(out).toContain("可见");
  expect(out).toContain("末行");
  expect(out).not.toMatch(/private|javascript|<script|track|onmouseover|url\(/);
});

it("redacts blind and group addresses even inside nested HTML and does not repeat CID images",()=>{
  const msg={...original,body:'<div>Bcc: hidden@example.net</div><div><b>To:</b> class@example.net</div><div>继续</div>'};
  const hidden=fudanQuote(msg,"forward",config,true);
  expect(JSON.stringify(hidden)).not.toMatch(/class@|hidden@|campus@/);
  expect(hidden.quote).toContain("继续");
  const inline = {...original,body:'<p>甲</p><img src="cid:icon"><p>乙</p>',attachments:[{id:"1",cid:"icon",filename:"test.png",mimeType:"image/png",size:1}]};
  expect(make("forward","",inline)).toMatch(/甲.*src="cid:icon".*乙/);
  expect(make("forward","",inline).match(/cid:icon/g)).toHaveLength(1);
  expect(make("reply","",inline)).not.toContain("cid:icon");
});

it("keeps the display name out of SMTP routing and away from aliases and unrelated presets",()=>{
  expect(senderName(config)).toBe("何小云 <campus@example.org>");
  expect(senderName(config,"其他姓名 <campus@example.org>")).toBe(senderName(config));
  expect(senderName({...config,preset:"qq"})).toBeUndefined();
  expect(senderName({...config,selfAliases:["alt@example.org"]},"alt@example.org")).toBe("alt@example.org");
  expect(()=>senderName(config,"other@example.org")).toThrow();
  expect(()=>senderName({...config,displayName:"甲\nBcc: 乙"})).toThrow();
});

it("only copies matching plain introductions from a sent reply without redirecting it",()=>{
  const sent={...original,from:senderName(config)!,fromAddresses:[config.email],inReplyTo:original.rfcMessageId,
    to:[original.from],bcc:[],subject:"Re:自拟",body:make("reply","引言 & 问好")};
  const copy=(m:EmailMessage)=>previousReply(m,original,config.email,[original.from]);
  expect(copy(sent)).toEqual({subject:"Re:自拟",body:"引言 & 问好"});
  for(const patch of [{to:["other@example.net"]},{bcc:["blind@example.org"]},{inReplyTo:"other"},{from:"other@example.org"},
    {body:"<script>alert(0)</script>"+sent.body},{bodyIsHtml:false},{attachments:[{id:"i"}]}])
    expect(()=>copy({...sent,...patch} as EmailMessage)).toThrow();
});

it("encodes long HTML as paired alternatives inside a multipart attachment envelope",()=>{
  const from=senderName(config)!;
  const html=make("forward","长".repeat(1200));
  const raw=buildRawMimeMessage({from,to:[original.from],subject:"Fw:会议",body:html,html:true,alternativeText:"备选",
    attachments:[{filename:"报告.txt",mimeType:"text/plain",data:Buffer.from("fixture")}]});
  const wire=prepareDelivery(raw,from,[original.from],"fudan");
  expect(wire.envelope).toEqual({from:config.email,to:["friend@example.net"]});
  const text=wire.raw.toString();
  expect(text).toMatch(/multipart\/mixed[\s\S]+multipart\/alternative[\s\S]+text\/plain[\s\S]+text\/html[\s\S]+attachment/);
  expect(Math.max(...text.split("\r\n").map(l=>Buffer.byteLength(l)))).toBeLessThan(999);
});
