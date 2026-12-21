// Shared by the sealed worker and the standalone synthetic stdio probe.
// No mailbox, filesystem or host dependencies. Untrusted text is never markup.
export function reviewHtml(mode: "mail" | "probe"): string {
  const progress =
    mode === "mail"
      ? String.raw`   if(go&&r.individual){
     cancel.textContent="停止剩余投递";cancel.disabled=false;
     cancel.onclick=e=>{if(e.isTrusted){cancel.disabled=true;call("stop_delivery",{review_id:r.id},4)}};
     poll=setInterval(()=>call("delivery_status",{review_id:r.id},3),4000);
   }`
      : "";
  return String.raw`<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;font:14px/1.6 system-ui;color:light-dark(#1d2b2a,#ecf4f2)}
body{margin:16px;overflow-wrap:anywhere}h2{font-size:19px;line-height:1.35;margin:8px 0 12px}small{color:light-dark(#536765,#bccbc9)}
section,details{border-top:1px solid #8998a544;padding:9px 0}pre{white-space:pre-wrap;font:inherit;margin:6px 0;max-height:240px;overflow:auto}
summary{font-weight:550}summary::marker{color:light-dark(#086557,#8dd9cb)}
.mode{display:inline-block;font-size:12px;color:light-dark(#07564b,#a4e6d9);background:#3baf9619;padding:3px 9px;border-radius:6px;margin:6px 0 10px}
.attachment{padding:3px 0}.line{padding:3px 0}
textarea:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid #29937d;outline-offset:2px}
textarea{margin-top:6px;width:100%;box-sizing:border-box;background:transparent;color:inherit;border:1px solid #8998a580;border-radius:10px;padding:10px;font:inherit;resize:vertical;line-height:1.6}
summary,button{cursor:pointer}footer{display:flex;flex-wrap:wrap;gap:10px;justify-content:end;padding-top:10px}
button{border-radius:20px;padding:7px 16px;border:0;font:inherit}button:disabled{opacity:.5;cursor:default}#send{background:#086557;color:white}
.warn{padding:8px 12px;border-left:3px solid #c68a37;background:#c68a3710}
</style>
<main id="main"></main><pre id="status" role="status">正在加载审阅内容…</pre>
<script>
const main=document.getElementById("main"), statusLine=document.getElementById("status");
function add(tag,text="",root=main){
 const el=document.createElement(tag);el.textContent=text;root.append(el);return el;
}
function post(method,params,id){parent.postMessage({jsonrpc:"2.0",method,params,...(id===undefined?{}:{id})},"*")}
function call(name,args,id){post("tools/call",{name,arguments:args},id)}
let loaded=false, initialized=false, poll, finished=false, targets=[];
function render(r){
 if(loaded)return;
 if(!r?.token){statusLine.textContent="宿主没有提供本次审阅信息，无法提交。";return;}
 loaded=true;statusLine.textContent="";
 add("small","MailAster　·　"+r.account+"　·　"+r.id);
 add("h2",r.subject||"（无主题）");
 add("div","发件人　"+r.from).className="line";
 add("div",r.individual?"分别发送 "+r.to.length+" 封 · 每人只看到自己的地址":"普通邮件 · To 和 Cc 互相可见").className="mode";
 if(r.individual)targets=r.to;
 let position=0;
 for(const [key,addresses] of [["收件人 To",r.to],["抄送 Cc",r.cc],["密送 Bcc",r.bcc]]){
   if(!addresses.length&&key!=="收件人 To"&&!r.cc.length&&!r.bcc.length){
     if(key==="抄送 Cc")add("small","抄送 Cc 和密送 Bcc 均为空");
     continue;
   }
   const values=addresses.map(address=>(++position)+". "+address);
   if(values.length>3){
     const panel=add("details");add("summary",key+"（"+values.length+"）",panel);add("pre",values.join("\n"),panel);
   }else add("div",key+"　"+(values.join("，")||"无"));
 }
 if(r.duplicates)add("small","已移除 "+r.duplicates+" 个重复地址");
 const files=add("section",r.files.length?"附件（"+r.files.length+"）":"无附件");
 for(const f of r.files)add("div",(f.original?"原信 · ":"")+(f.cid?"内嵌图片 · ":"")+f.name+"　"+f.size+" 字节",files).className="attachment";
 if(r.files.length)add("small","请核查附件是否含有名单和隐私信息。",files);
 if(r.warning)add("p",r.warning).className="warn";
 const inputs=r.bodies.map((body,i)=>{
   const panel=add(r.bodies.length>1?"details":"section");
   add(r.bodies.length>1?"summary":"div",(r.bodies.length>1?r.to[i]+" · ":"")+(r.html?"正文 HTML 源码":r.bodies.length===1&&r.to.length>1&&r.individual?"编辑正文 · 修改将应用到全部 "+r.to.length+" 封":"编辑正文"),panel);
   const el=add("textarea","",panel);el.rows=6;el.value=body;el.setAttribute("aria-label","正文 "+(i+1));return el;
 });
 if(r.quote){const panel=add("details");add("summary","核对原信（只读）",panel);add("pre",r.quote,panel);}
 const bar=add("footer"),cancel=add("button","取消",bar),send=add("button",r.title,bar);
 send.id="send";
 function expire(){
    r.token=null;
    send.disabled=cancel.disabled=true;
    statusLine.textContent="审阅已过期，本次未提交。请重新准备。";
 }
 const timer=setTimeout(expire,Math.max(0,r.expires-Date.now()));
 if(r.expires<=Date.now())expire();
 function decide(e,go){
   if(!e.isTrusted||!navigator.userActivation?.isActive||!r.token)return;
   clearTimeout(timer);
   if(r.expires<=Date.now()){expire();return;}
   send.disabled=cancel.disabled=true;
   const bodies=go?inputs.map(t=>t.value):[];
   inputs.forEach(t=>t.readOnly=true);
   statusLine.textContent=go?"正在提交…":"正在取消…";
   call("${mode === "mail" ? "review_interaction" : "probe_result"}",{token:r.token,action:go?"dispatch":"cancel",bodies},2);
   r.token=null;
   ${progress}
 }
 cancel.onclick=e=>decide(e,false);send.onclick=e=>decide(e,true);
}
addEventListener("message",e=>{
 if(e.source!==parent)return;const m=e.data||{};
 if(m.id===1&&m.result&&!initialized){initialized=true;post("ui/notifications/initialized",{})}
 if(m.id===1&&m.error)statusLine.textContent="当前宿主未能打开审阅，本次未提交。";
 if(m.method==="ui/notifications/tool-result")render(m.params?._meta?.review);
 if(m.id===2||m.id===3||m.id===4){
   if(finished)return;
   if(m.id===2){finished=true;clearInterval(poll);document.querySelectorAll("button").forEach(b=>b.disabled=true)}
   const result=m.result?.content?.[0]?.text||m.result?.structuredContent?.receipt||"无法核实回执，请查原编号，勿重复提交。";
   statusLine.textContent=result.replace(/^(\d+)\. /gm,(label,n)=>targets[n-1]?label+targets[n-1]+"　":label);
 }
});
function readWidgetMetadata(metadata){
 const review=metadata?.mcp_tool_result?._meta?.review??metadata?.call_tool_result?._meta?.review??metadata?.review;
 if(review)render(review);
}
window.addEventListener("openai:set_globals",e=>readWidgetMetadata(e.detail?.globals?.toolResponseMetadata));
post("ui/initialize",{protocolVersion:"2026-01-26",appInfo:{name:"mailaster-review",version:"1.0.0"},appCapabilities:{}},1);
setTimeout(()=>{
 if(loaded)return;
 statusLine.textContent=initialized?"未收到审阅内容，无法提交。":"未连接到聊天界面，无法提交。";
},8000);
readWidgetMetadata(window.openai?.toolResponseMetadata);
if(typeof ResizeObserver==="function")new ResizeObserver(()=>{
 if(initialized)post("ui/notifications/size-changed",{height:document.body.offsetHeight+32});
}).observe(document.body);
</script></html>`;
}
