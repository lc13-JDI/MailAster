export const reviewTiming = { lifetime: 5 * 60000, gracePeriod: 10 * 60000, recoveryWindow: 24 * 60 * 60000 };

// Used by both the signed worker and the mailbox-free desktop probe.
// Never interpolate mail content into this document. All mail is rendered as text.
export function reviewHtml(mode: "mail" | "probe"): string {
  const tools =
    mode === "mail"
      ? { action: "review_interaction", status: "delivery_status", stop: "stop_delivery" }
      : { action: "probe_result" };
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${styles}</style>
<main id="main"></main><div id="status" role="status">正在加载审阅内容…</div>
<script>
const tools = ${JSON.stringify(tools)};
const {lifetime,gracePeriod,recoveryWindow} = ${JSON.stringify(reviewTiming)};
${script}
</script></html>`;
}

const styles = String.raw`
:root{
 color-scheme:light dark;
 --ink:light-dark(#152f35,#f1f6f5);--muted:light-dark(#526a70,#b7c9cb);
 --line:light-dark(#d8e4e4,#3b5253);--soft:light-dark(#f1f6f5,#213637);
 --accent:light-dark(#006b5c,#94e0ca);--mint:light-dark(#e2f5ee,#1d413a);
 --amber:light-dark(#884806,#ffca8c);--sand:light-dark(#fff1dc,#49331e);
 font:14px/1.55 system-ui,-apple-system,sans-serif;color:var(--ink)
}
*{box-sizing:border-box}
body{margin:0;padding:clamp(12px,3vw,24px);overflow-wrap:anywhere}
main{max-width:820px;margin:auto}
h2,h3,p,pre{margin:0}h2{font-size:18px;letter-spacing:.02em}h3{font-size:14px}
small,.muted,#status{font-size:12px;color:var(--muted)}
header,footer,.row,.nav,.actions,.file,.between{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
header,footer,.between{justify-content:space-between}
header{padding-bottom:13px;border-bottom:1px solid var(--line);margin-bottom:12px}
.nav{gap:4px}.counter{font-variant-numeric:tabular-nums;min-width:52px;text-align:center}
button,input,textarea,select{font:inherit;color:inherit}
button,summary,select{cursor:pointer}
button{background:transparent;border:none;border-radius:9px;padding:7px 10px;color:var(--accent);font-weight:550}
button:hover:not(:disabled){background:var(--mint)}
button:disabled{cursor:default;opacity:.45}
button.primary{background:#006b5c;color:white;padding:10px 19px}
button.primary:hover:not(:disabled){background:#005448}
button.secondary{border:1px solid var(--line);color:var(--ink);padding:9px 13px}
button.quiet{color:var(--muted);font-weight:400}
button.compact{padding:4px 6px;font-size:13px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.pill,.diff{display:inline-block;font-size:12px;font-weight:550;padding:3px 10px;border-radius:20px;background:var(--mint);color:var(--accent)}
.diff,.warning{background:var(--sand);color:var(--amber)}
.notice{background:var(--sand);color:var(--amber);border-radius:10px;padding:14px 16px}
.notice h2{margin-bottom:4px}.notice p{font-size:13px}
.receipts{max-height:280px;overflow:auto}
.receipt{display:flex;justify-content:space-between;flex-wrap:wrap;align-items:baseline;gap:4px 16px;padding:10px 0;border-bottom:1px solid var(--line);font-size:13px}
.receipt strong{font-weight:550;flex:1;min-width:min(100%,170px)}
.receipt span{color:var(--accent)}.receipt .attention{color:var(--amber)}
.warning{font-size:13px;border-radius:8px;padding:9px 12px;margin:9px 0}
.field{display:grid;grid-template-columns:58px minmax(0,1fr);align-items:baseline;margin:11px 0;gap:8px}
.label{font-size:13px;color:var(--muted)}
input,textarea,select{width:100%;border:1px solid var(--line);border-radius:8px;background:transparent;padding:9px 11px}
textarea,pre{white-space:pre-wrap;line-height:1.65}
textarea{resize:vertical;min-height:128px;display:block}
input.subject{font-weight:550}
.file{gap:5px;padding:6px 8px;border-radius:8px;background:var(--soft);margin-bottom:6px}
button.drop{display:flex;gap:12px;align-items:center;text-align:left;border:1px dashed var(--accent);padding:13px 15px;width:100%;margin:5px 0;background:transparent}
.drop .plus{border-radius:50%;width:30px;height:30px;background:var(--mint);display:grid;place-items:center;font-size:19px;line-height:1}
.drop strong,.drop small{display:block}.drop strong{font-size:14px}.drop small{font-weight:400;margin-top:2px}
button.drop.over,button.drop.uploading{background:var(--mint);border-style:solid;opacity:1}
.drop.over .plus{background:var(--accent);color:var(--mint)}
.grow{flex:1;min-width:90px}
summary{font-weight:550;padding:8px 0;color:var(--accent)}
pre{font-family:inherit;overflow:auto;max-height:230px;font-size:13px}
.common{background:var(--soft);border-radius:10px;margin:14px 0;padding:12px 15px}
.common h3{margin:7px 0}
.common pre{max-height:110px}
.list{max-height:287px;overflow:auto;border-block:1px solid var(--line);margin:7px 0}
.mail{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr) auto 10px;gap:10px;align-items:center;width:100%;border-bottom:1px solid var(--line);padding:12px 6px;text-align:left;color:var(--ink);border-radius:0;font-size:13px}
.mail:last-child{border-bottom:0}.mail:focus-visible{outline-offset:-2px}
.summary{font-weight:400;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
footer{margin-top:15px;border-top:1px solid var(--line);padding-top:14px}
.actions{margin-left:auto}.meta{margin:13px 0 0;font-size:12px;color:var(--muted)}
#status{white-space:pre-wrap;max-height:230px;overflow:auto}
#status:not(:empty){padding-top:9px}
@media(max-width:490px){
 body{padding:12px}.field{grid-template-columns:45px minmax(0,1fr);gap:6px}
 .mail{grid-template-columns:minmax(0,1fr) auto 10px;gap:4px 8px}
 .mail .summary{grid-column:1;grid-row:2}.mail .diff,.mail .muted{grid-column:2;grid-row:1/3}
 .mail .arrow{grid-column:3;grid-row:1/3}
 .actions{gap:6px}button.primary{padding:9px 12px}button.secondary{padding:8px 9px}
 .file .grow{flex-basis:100%}
}
`;

const script = String.raw`
const main = document.getElementById("main"),
  statusLine = document.getElementById("status");
function add(tag, text = "", root = main, cls = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = cls;
  root.append(el);
  return el;
}
function button(root, label, fn, cls = "compact", disabled = false) {
  const b = add("button", label, root, cls);
  b.type = "button";
  b.disabled = disabled;
  b.onclick = fn;
  return b;
}
function post(method, params, id) {
  parent.postMessage({ jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }) }, "*");
}
let loaded = false,
  initialized = false,
  serial = 1;
const callbacks = new Map();
function call(name, args, callback, timeout) {
  const id = ++serial;
  if (timeout) {
    const timer = setTimeout(() => {
      if (callbacks.delete(id)) callback(undefined);
    }, timeout);
    callbacks.set(id, (result) => {
      clearTimeout(timer);
      callback(result);
    });
  } else callbacks.set(id, callback);
  post("tools/call", { name, arguments: args }, id);
}
function render(r) {
  if (loaded) return;
  if (!r?.token || !r.pages?.length) {
    statusLine.textContent = "宿主未提供完整审阅内容，无法提交。";
    return;
  }
  loaded = true;
  statusLine.textContent = "";
  const limit = r.limits?.attachmentBytes ?? 25 * 1024 * 1024;
  const limitLabel = limit % 1048576 === 0 ? limit / 1048576 + " MiB" : limit + " 字节";
  const tooLarge = "本封附件合计超过 " + limitLabel + "，请减小文件或改用网页版超大附件。";
  let pages = r.pages,
    multiple = pages.length > 1;
  const remaining = () => pages.filter((p) => !p.done);
  let page = multiple ? null : pages[0],
    busy = false,
    finished = false,
    poll,
    clock,
    common = null,
    byDiff = true;
  let receipt = "",
    uploadNote = "",
    previousId = "",
    phase = "",
    countdown;
  const address = (p) => p.to.join("，") || "无";
  const fileKey = (p) => JSON.stringify(p.files.map((f) => [f.name, f.size, f.group]));
  function signature(p) {
    return JSON.stringify([p.subject, p.body, fileKey(p)]);
  }
  function differences(p, base) {
    return [
      p.subject !== base.subject ? "主题" : "",
      p.body !== base.body ? "正文" : "",
      fileKey(p) !== fileKey(base) ? "附件" : "",
    ]
      .filter(Boolean)
      .join("、");
  }
  function largest(list) {
    const groups = new Map();
    for (const p of list) {
      const k = signature(p);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    }
    return [...groups.values()].sort((a, b) => b.length - a.length)[0];
  }
  function view(p) {
    page = p;
    common = null;
    statusLine.textContent = "";
    draw();
  }
  function field(label) {
    const row = add("div", "", main, "field");
    add("span", label, row, "label");
    return add("div", "", row);
  }
  function heading(title, badge) {
    const h = add("header"),
      left = add("div", "", h, "row");
    add("h2", title, left);
    if (badge) add("span", badge, left, "pill");
    return add("div", "", h, "nav");
  }
  function sender() {
    const who = field("发件人");
    add("strong", r.from || r.account, who);
    add("small", "　" + r.account, who);
    if (r.duplicates) add("small", "已去重 " + r.duplicates + " 个地址");
    if (r.warning) add("p", r.warning, main, "warning");
  }
  function quote() {
    if (!r.quote) return;
    const q = add("details");
    add("summary", "核对原信（只读）", q);
    add("pre", r.quote, q);
  }
  function editor(p) {
    const subject = add("input", "", field("主题"), "subject");
    subject.value = p.subject;
    subject.placeholder = "（无主题）";
    subject.setAttribute("aria-label", "邮件主题");
    subject.oninput = () => {
      p.subject = subject.value;
      p.modified = true;
    };
    const body = add("textarea", "", field("正文"));
    body.rows = 6;
    body.value = p.body;
    body.maxLength = 500000;
    body.setAttribute("aria-label", "正文");
    body.oninput = () => {
      p.body = body.value;
      p.modified = true;
    };
    if (r.html) add("small", "此封使用 HTML 源码，请核对标签和链接。");
  }
  function attach(p) {
    const area = field("附件");
    for (const f of p.files) {
      const row = add("div", "", area, "file"),
        name = add("div", "", row, "grow");
      add("strong", f.name, name);
      add(
        "small",
        "　" + f.size.toLocaleString() + " 字节" + (f.cid ? " · 内嵌只读" : f.original ? " · 原信" : ""),
        name,
      );
      if (!f.cid) {
        if (r.canPick) button(row, "替换", (e) => pick(e, p, f));
        button(row, "移除", () => {
          (p.removed ??= []).push(f);
          p.files = p.files.filter((x) => x !== f);
          p.modified = true;
          draw();
        });
      }
    }
    const canDrop =
      r.canPick && Number.isSafeInteger(r.dropBytes) && r.dropBytes > 0 && typeof FileReader === "function";
    if (!p.files.length && !canDrop) add("small", "无附件　", area);
    if (p.removed?.length)
      button(area, "恢复移除的附件", () => {
        const total = [...p.files, ...p.removed].reduce((n, f) => n + f.size, 0);
        if (total > limit) {
          statusLine.textContent = tooLarge;
          return;
        }
        p.files.push(...p.removed);
        p.removed = [];
        draw();
      });
    if (canDrop) dropZone(area, p);
    else if (r.canPick) button(area, "＋ 添加附件", (e) => pick(e, p));
    if (p.files.length) add("small", "请核对文件内容，避免附带名单或私人信息。", area);
  }
  function dropZone(area, p) {
    const zone = button(area, "", (e) => pick(e, p), "drop");
    zone.setAttribute("aria-label", "添加附件，拖入文件或点击选择");
    const icon = add("span", "＋", zone, "plus");
    icon.setAttribute("aria-hidden", "true");
    const info = add("span", "", zone, "grow");
    const prompt = add("strong", "拖入文件或点击选择", info);
    const hint = add("small", "仅本封 · 合计 ≤ " + limitLabel + (r.limits?.fallback ? "（暂用上限）" : ""), info);
    const reset = () => {
      zone.className = "drop";
      prompt.textContent = "拖入文件或点击选择";
    };
    zone.ondragenter = zone.ondragover = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (busy || finished || currentPhase() !== "active" || !Array.from(e.dataTransfer?.types || []).includes("Files"))
        return;
      e.dataTransfer.dropEffect = "copy";
      zone.className = "drop over";
      prompt.textContent = "松开以添加到本封";
    };
    zone.ondragleave = (e) => {
      if (!zone.contains(e.relatedTarget)) reset();
    };
    zone.ondrop = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      reset();
      // A system drop is a trusted DragEvent, but may not grant transient
      // activation. Only file import uses this path. Sending always requires a click.
      if (!e.isTrusted || busy || finished || page !== p || !r.token) return;
      if (currentPhase() !== "active") return draw();
      const files = Array.from(e.dataTransfer?.files || []);
      const items = Array.from(e.dataTransfer?.items || []).filter((i) => i.kind === "file");
      if (!files.length || items.some((i) => i.webkitGetAsEntry?.()?.isDirectory)) {
        statusLine.textContent = "请拖入文件，或点击选择。暂不支持文件夹和链接。";
        return;
      }
      if (files.some((f) => !f.size || f.webkitRelativePath || !f.name)) {
        statusLine.textContent = "请移除空文件或文件夹后重试。";
        return;
      }
      if (r.individual && files.some((f) => /\.eml$/i.test(f.name))) {
        statusLine.textContent = "逐封发送不支持原始邮件文件，请移除 .eml 后重试。";
        return;
      }
      const total = p.files.concat(files).reduce((sum, f) => sum + f.size, 0);
      if (total > limit) {
        statusLine.textContent = tooLarge;
        return;
      }
      busy = true;
      lock();
      zone.className = "drop uploading";
      statusLine.textContent = "";
      let count = 0;
      try {
        for (const file of files) {
          const ref =
            "drop-" +
            Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
          prompt.textContent = "正在添加 " + (count + 1) + " / " + files.length;
          for (let offset = 0; offset < file.size; offset += r.dropBytes) {
            const end = Math.min(offset + r.dropBytes, file.size);
            hint.textContent = file.name + " · " + Math.floor((100 * offset) / file.size) + "%";
            const bytes = await readChunk(file.slice(offset, end));
            if (currentPhase() !== "active") throw Error();
            const drop = { ref, name: file.name, size: file.size, offset, bytes };
            const result = await new Promise((resolve) =>
              call(tools.action, { action: "drop", token: r.token, id: p.id, drop }, resolve, 15000),
            );
            if (result?.isError || result?.structuredContent?.received !== end) throw Error();
          }
          p.files.push({ ref, group: ref, name: file.name, size: file.size });
          p.modified = true;
          count++;
        }
        statusLine.textContent = "已添加 " + count + " 个附件。";
      } catch {
        statusLine.textContent =
          (count ? "已添加 " + count + " 个附件，其余文件未添加。" : "未添加附件。") + "请核对文件名，或点击选择。";
      } finally {
        busy = false;
        if (currentPhase() !== "active")
          uploadNote = "本次拖入成功 " + count + " / " + files.length + " 个，请恢复后核对附件。";
        draw();
      }
    };
  }
  function readChunk(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const timeout = setTimeout(() => reader.abort(), 15000);
      reader.onload = () => {
        clearTimeout(timeout);
        resolve(reader.result.split(",")[1]);
      };
      reader.onerror = reader.onabort = () => {
        clearTimeout(timeout);
        reject(Error("File read failed"));
      };
      reader.readAsDataURL(blob);
    });
  }
  function trusted(e) {
    return e.isTrusted && navigator.userActivation?.isActive && !busy && !finished;
  }
  function pick(e, p, old) {
    if (!trusted(e)) return;
    if (Date.now() >= r.expires) return draw();
    busy = true;
    lock();
    statusLine.textContent = "请在系统窗口选择文件…";
    call(tools.action, { token: r.token, action: "pick", id: p.id }, (result) => {
      busy = false;
      const f = result?._meta?.file;
      if (f) {
        const total = p.files.reduce((sum, item) => sum + (item === old ? 0 : item.size), f.size);
        if (total > limit) statusLine.textContent = tooLarge;
        else {
          if (old) {
            (p.removed ??= []).push(old);
            p.files[p.files.indexOf(old)] = f;
          } else p.files.push(f);
          p.modified = true;
          statusLine.textContent = "已更新本封附件。";
        }
      } else
        statusLine.textContent = result?.isError
          ? receiptText(result)
          : "未添加附件。若选取不可用，请在对话中指定文件后重新准备。";
      draw();
    });
  }
  function detail(p, list) {
    const i = list.indexOf(p);
    const nav = heading(multiple ? "逐封审阅" : "审阅邮件", r.individual ? "分别发送" : "普通邮件");
    if (multiple) {
      button(nav, "‹ 上一封", () => view(list[i - 1]), "compact", i === 0);
      add("strong", i + 1 + " / " + list.length, nav, "counter");
      button(nav, "下一封 ›", () => view(list[i + 1]), "compact", i === list.length - 1);
    }
    p.seen = true;
    sender();
    const to = field("收件人");
    add("strong", address(p), to);
    if (!p.cc.length && !p.bcc.length) add("small", "　无抄送或密送", to);
    if (p.cc.length) add("span", p.cc.join("，"), field("抄送"));
    if (p.bcc.length) add("span", p.bcc.join("，"), field("密送"));
    if (!r.individual && p.to.length + p.cc.length > 1)
      add("p", "普通多人邮件，收件人与抄送地址相互可见。", main, "warning");
    editor(p);
    attach(p);
    quote();
    const bar = add("footer");
    button(bar, multiple ? "取消剩余" : "取消", (e) => decide(e, "cancel"), "quiet");
    const actions = add("div", "", bar, "actions");
    if (multiple) button(actions, "返回总览 (" + list.length + " 封)", () => view(null), "secondary");
    // Single-page and batch actions never share the primary button.
    submitButton(actions, multiple ? "发送本封" : "发送", (e) => decide(e, "send_one", [p]));
  }
  function editCommon() {
    heading("统一编辑", common.targets.length + " 封");
    add("p", "仅修改下列相同邮件的主题和正文。已单独修改的邮件保持不变。", main, "muted");
    const scope = add("details");
    add("summary", "查看适用名单", scope);
    add("pre", common.targets.map(address).join("\n"), scope);
    editor(common);
    const bar = add("footer");
    button(bar, "放弃统一修改", () => view(null), "quiet");
    button(
      bar,
      "应用到 " + common.targets.length + " 封",
      () => {
        for (const p of common.targets) {
          p.subject = common.subject;
          p.body = common.body;
          p.seen = false;
        }
        view(null);
      },
      "primary",
    );
  }
  function overview(list) {
    const nav = heading("发送总览", list.length + " 封待发");
    button(nav, "逐封审阅 ›", () => view(list[0]));
    sender();
    add("small", "每封只发给对应收件人。" + (r.html ? " 正文为 HTML 源码。" : ""));
    const group = largest(list),
      base = group[0],
      same = group.length;
    const targets = group.filter((p) => !p.modified);
    if (same > 1) {
      const box = add("div", "", main, "common"),
        row = add("div", "", box, "between");
      add("strong", same + " 封使用相同内容", row);
      if (targets.length > 1)
        button(row, "统一编辑", () => {
          common = { targets, subject: base.subject, body: base.body };
          draw();
        });
      add("h3", base.subject || "（无主题）", box);
      add("pre", base.body, box);
      add(
        "small",
        base.files.length ? "附件　" + base.files.map((f) => f.name + " (" + f.size + " 字节)").join("，") : "无附件",
        box,
      );
    }
    const row = add("div", "", main, "between"),
      label = add("div", "", row, "row");
    add("h3", "收件名单", label);
    if (same < list.length) {
      add("span", same === 1 ? "逐封不同" : list.length - same + " 封有差异", label, "diff");
      if (same > 1)
        button(row, byDiff ? "恢复原顺序" : "优先显示差异", () => {
          byDiff = !byDiff;
          draw();
        });
    }
    const panel = add("div", "", main, "list");
    const order = list.map((p) => ({ p, diff: differences(p, base) }));
    if (byDiff && same > 1) order.sort((a, b) => Number(!!b.diff) - Number(!!a.diff));
    for (const { p, diff } of order) {
      const b = button(panel, "", () => view(p), "mail");
      add("strong", address(p), b);
      add("span", p.subject || "（无主题）", b, "summary");
      const state = p.modified ? "已修改" : p.seen ? "已查看" : "";
      const change = same > 1 ? diff : "";
      const label = [state, change].filter(Boolean).join(" · ") || (same === 1 ? "待查看" : "相同内容");
      add("span", label, b, change || p.modified ? "diff" : "muted");
      add("span", "›", b, "arrow");
    }
    quote();
    const bar = add("footer"),
      state = add("div", "", bar);
    const unseen = list.filter((p) => !p.seen).length;
    add("strong", unseen ? "还有 " + unseen + " 封未打开" : "已查看全部待发邮件", state);
    add("div", "将分别发送给上述 " + list.length + " 位收件人", state, "muted");
    const actions = add("div", "", bar, "actions");
    button(actions, "取消", (e) => decide(e, "cancel"), "quiet");
    submitButton(actions, (list.length === pages.length ? "确认并发送全部 " : "发送剩余 ") + list.length + " 封", (e) =>
      decide(e, "dispatch", list),
    );
  }
  function submitButton(root, label, fn) {
    button(root, (tools.status ? "" : "模拟") + label, fn, "primary");
  }
  function currentPhase() {
    const elapsed = Date.now() - r.expires;
    if (elapsed < 0) return "active";
    if (elapsed < gracePeriod) return "expired";
    if (elapsed < recoveryWindow - lifetime) return "ended";
    return "unavailable";
  }
  function timeLeft(until) {
    const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  }
  function tick() {
    if (busy || finished) return;
    if (phase !== currentPhase()) return draw();
    if (phase === "active") {
      countdown.textContent = "有效期 " + timeLeft(r.expires);
      countdown.className = r.expires - Date.now() > 60000 ? "muted" : "diff";
    } else if (phase === "expired") countdown.textContent = "还可恢复 " + timeLeft(r.expires + gracePeriod);
  }
  function notice(title, description) {
    const panel = add("div", "", main, "notice");
    panel.setAttribute("role", "alert");
    add("h2", title, panel);
    add("p", description, panel);
  }
  function unavailable() {
    finished = true;
    clearInterval(clock);
    r.token = null;
    main.replaceChildren();
    notice("此卡片已失效", "无法恢复这次审阅。请在对话中核对回执，只为确认未提交的邮件重新生成卡片。");
    add("p", "审阅编号 " + r.id, main, "meta");
    statusLine.textContent = "";
    if (tools.status)
      button(main, "查看回执", () =>
        call(tools.status, { review_id: r.id }, (result) => {
          statusLine.textContent = display(result);
        }),
      );
  }
  function timeoutView(list) {
    const ended = phase === "ended";
    notice(
      ended ? "审阅已失效" : "审阅已过期",
      ended
        ? "原审阅已结束。只会重新生成未提交的邮件，不会自动发送。"
        : "发送已暂停。恢复后可继续编辑，点击发送才会投递。",
    );
    if (uploadNote) add("p", uploadNote, main, "warning");
    if (ended) add("small", "仅限原会话，最多保留 24 小时。");
    const info = add("details");
    add("summary", "查看这 " + list.length + " 封邮件", info);
    add("pre", list.map((p) => address(p) + "　" + (p.subject || "（无主题）")).join("\n"), info);
    const bar = add("footer");
    button(bar, ended ? "放弃恢复" : "取消", (e) => decide(e, "cancel"), "quiet");
    button(bar, ended ? "重新生成卡片" : "恢复审阅", (e) => decide(e, "renew"), "primary");
  }
  function draw() {
    main.replaceChildren();
    phase = currentPhase();
    if (phase === "unavailable") return unavailable();
    const list = remaining();
    if (!tools.status) add("p", "模拟审阅 · 不会发送真实邮件", main, "warning");
    if (phase !== "active") {
      statusLine.textContent = "";
      timeoutView(list);
    } else if (common) editCommon();
    else if (page) detail(page, list);
    else overview(list);
    const meta = add("div", "", main, "between meta");
    add("span", "MailAster　·　审阅编号 " + r.id, meta);
    countdown = add("span", "", meta);
    if (previousId) add("small", "上次审阅 " + previousId);
    if (receipt) {
      const history = add("details");
      add("summary", "查看逐封回执", history);
      add("pre", receipt, history);
    }
    tick();
  }
  function lock() {
    main.querySelectorAll("button,input,textarea").forEach((b) => (b.disabled = true));
  }
  // Keep the complete protocol report in the disclosure, including IDs and
  // recipient positions. Only condense known rows, never hide unfamiliar errors.
  function parseReport(raw) {
    const rows = [],
      notes = [];
    for (const line of raw.split("\n")) {
      if (!line || line === "实际收到需另行核实。" || line === "审阅编号 " + r.id) continue;
      const match = /^(\d+)\. ([0-9a-f]{8}) (.+)$/.exec(line);
      if (!match || pages[Number(match[1]) - 1]?.id !== match[2]) {
        notes.push(line);
        continue;
      }
      const i = Number(match[1]) - 1;
      const detail =
        /^SMTP (accepted|partial|rejected|unknown|cancelled|not-submitted) · 接受 (\d+) · 拒绝 (\d+)(.*?) · 归档 (done|pending|not-applicable) · 草稿清理 (done|pending|not-applicable)$/.exec(
          match[3],
        );
      let label = match[3],
        ok = false;
      if (detail) {
        const [, state, accepted, rejected, positions, archive, cleanup] = detail;
        label = {
          accepted: "已发送",
          partial: "接受 " + accepted + " · 拒收 " + rejected,
          rejected: "全部拒收",
          unknown: "回执未知，请勿重发",
          cancelled: "已取消",
          "not-submitted": "未提交",
        }[state];
        if (state === "partial") label += positions;
        if (archive === "pending") label += " · 归档待核对";
        if (cleanup === "pending") label += " · 草稿待清理";
        ok = label === "已发送";
      }
      rows.push({ i, label, ok });
    }
    return { rows, notes };
  }
  function display(result) {
    const raw = receiptText(result);
    const { rows, notes } = parseReport(raw);
    if (!rows.length) return raw;
    return notes.concat(rows.map((row) => row.i + 1 + ". " + address(pages[row.i]) + "　" + row.label)).join("\n");
  }
  function finalReceipt(result) {
    const raw = receiptText(result);
    const { rows, notes } = parseReport(raw);
    if (!rows.length) {
      statusLine.textContent = raw;
      return;
    }
    statusLine.textContent = "";
    for (const note of notes) add("p", note, main, "warning");
    const panel = add("div", "", main, "receipts");
    for (const row of rows) {
      const el = add("div", "", panel, "receipt");
      add("strong", address(pages[row.i]), el);
      add("span", row.label, el, row.ok ? "" : "attention");
    }
    const details = add("details");
    add("summary", "完整回执", details);
    if (previousId) add("small", "上次审阅 " + previousId, details);
    add("pre", raw, details);
  }
  function receiptText(result) {
    return (
      result?.structuredContent?.receipt || result?.content?.[0]?.text || "无法核实结果，请查原审阅编号，勿重复提交。"
    );
  }
  function decide(e, action, selected = []) {
    if (!trusted(e) || !r.token) return;
    const sending = action === "dispatch" || action === "send_one";
    if ((sending && currentPhase() !== "active") || (action === "renew" && currentPhase() !== phase)) {
      draw();
      return;
    }
    if (sending && selected.some((p) => /[\r\n\t]/.test(p.subject) || p.body.length > 500000)) {
      statusLine.textContent = "请检查主题中的换行和制表符，正文不能超过 50 万字符。";
      return;
    }
    const args = { action, token: r.token };
    if (sending)
      args.edits = selected.map((p) => ({
        id: p.id,
        subject: p.subject,
        body: p.body,
        files: p.files.map((f) => f.ref),
      }));
    busy = true;
    r.token = null;
    lock();
    statusLine.textContent = sending
      ? "正在提交 " + selected.length + " 封…"
      : action === "cancel"
        ? "正在取消…"
        : phase === "ended"
          ? "正在重新生成卡片…"
          : "正在恢复审阅…";
    if (sending && selected.length > 1 && tools.status) {
      const epoch = serial;
      const update = (result) => {
        if (busy && !finished && epoch === progressEpoch) statusLine.textContent = display(result);
      };
      progressEpoch = epoch;
      const stop = button(
        main,
        "停止剩余投递",
        (ev) => {
          if (!ev.isTrusted || stop.disabled) return;
          stop.disabled = true;
          call(tools.stop, { review_id: r.id }, update);
        },
        "secondary",
      );
      poll = setInterval(() => call(tools.status, { review_id: r.id }, update), 4000);
    }
    call(
      tools.action,
      args,
      (result) => {
        busy = false;
        clearInterval(poll);
        progressEpoch = -1;
        const resumeUntil = result?.structuredContent?.resumeUntil;
        const fallback =
          action === "renew" ? r.renewals?.shift() : action === "send_one" ? selected[0].continuation : null;
        const next =
          result?._meta?.next ?? (Number.isFinite(resumeUntil) ? { token: fallback, expires: resumeUntil } : undefined);
        if (action === "renew" && (!next?.token || result?.isError)) return unavailable();
        if (next?.token && !result.isError) {
          const ids = result.structuredContent?.replacementIds ?? next.replacementIds;
          if (action === "renew" && ids) {
            const list = remaining();
            if (!Array.isArray(ids) || ids.length !== list.length || !ids.every((id) => /^[0-9a-f]{8}$/.test(id)))
              return unavailable();
            previousId = r.id;
            r.id = ids[0];
            pages = list;
            pages.forEach((p, i) => {
              p.id = ids[i];
              p.seen = false;
            });
            multiple = pages.length > 1;
            if (!multiple) page = pages[0];
          }
          r.token = next.token;
          r.expires = next.expires;
          if (sending) {
            const i = pages.indexOf(page);
            selected.forEach((p) => (p.done = true));
            receipt = display(result);
            page = pages.slice(i + 1).find((p) => !p.done) || remaining()[0];
            statusLine.textContent =
              receipt.split("\n").find((line) => line.startsWith(i + 1 + ". ")) || receiptText(result);
          } else {
            statusLine.textContent = uploadNote || receiptText(result);
            uploadNote = "";
          }
          draw();
          return;
        }
        finished = true;
        clearInterval(clock);
        main.replaceChildren();
        heading(action === "cancel" ? "审阅结束" : "投递结果", "审阅编号 " + r.id);
        finalReceipt(result);
      },
      action === "renew" ? 15000 : undefined,
    );
  }
  // Do not navigate to a file dropped outside an individual attachment area.
  function outsideDrop(e) {
    if (!Array.from(e.dataTransfer?.types || []).includes("Files")) return;
    e.preventDefault();
    if (e.type === "drop" && !busy && !finished && phase === "active")
      statusLine.textContent = "请将文件拖到对应邮件的附件框中。";
  }
  addEventListener("dragover", outsideDrop);
  addEventListener("drop", outsideDrop);
  let progressEpoch = -1;
  clock = setInterval(tick, 1000);
  draw();
}
addEventListener("message", (e) => {
  if (e.source !== parent) return;
  const m = e.data || {};
  if (m.id === 1 && m.result && !initialized) {
    initialized = true;
    post("ui/notifications/initialized", {});
  }
  if (m.id === 1 && m.error) statusLine.textContent = "当前宿主未能打开审阅，本次未提交。";
  if (m.method === "ui/notifications/tool-result") render(m.params?._meta?.review);
  const callback = !m.method && callbacks.get(m.id);
  if (callback) {
    callbacks.delete(m.id);
    callback(m.result);
  }
});
function readWidgetMetadata(metadata) {
  const review =
    metadata?.mcp_tool_result?._meta?.review ?? metadata?.call_tool_result?._meta?.review ?? metadata?.review;
  if (review) render(review);
}
window.addEventListener("openai:set_globals", (e) => readWidgetMetadata(e.detail?.globals?.toolResponseMetadata));
post(
  "ui/initialize",
  { protocolVersion: "2026-01-26", appInfo: { name: "mailaster-review", version: "5.0.0" }, appCapabilities: {} },
  1,
);
setTimeout(() => {
  if (!loaded) statusLine.textContent = initialized ? "未收到审阅内容，无法提交。" : "未连接到聊天界面，无法提交。";
}, 8000);
readWidgetMetadata(window.openai?.toolResponseMetadata);
if (typeof ResizeObserver === "function")
  new ResizeObserver(() => {
    if (initialized) post("ui/notifications/size-changed", { height: document.body.scrollHeight });
  }).observe(document.body);
`;
