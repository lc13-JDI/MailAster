// Public macOS installer. Runs with the verified standalone Node binary.
// Program files are managed independently of the mailbox data and Keychain.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const archiveName = "mailaster-0.1.0-dev.13.tgz";
const packageDigest = "a1aa1ae57cf2203ca682af4f0a91b65201242c4e71b1fbe0f39853e986bceb17";
const nodeDigest = "2e3f1286a7eb3736346ed1803e458a0ff909e2b2d5bc746144dcb76970e9b99d";
const receiptName = ".public-install.json";
const signatureFile = "codex-marketplace/plugins/mailaster/.mcp.json";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const currentFile = fileURLToPath(import.meta.url);
const root = join(process.env.HOME ?? "", "Library/Application Support/MailAster");

function run(command, args, options = {}) {
  const child = spawnSync(command, args, {stdio:"inherit", ...options});
  if (child.error || child.status !== 0) throw Error(options.failure ?? "安装步骤未完成，可重跑原入口。");
}

function ensureDirectory(path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid()) throw Error("MailAster 的程序目录必须是当前用户持有的普通目录。");
}

function atomicFile(path, bytes, mode) {
  const temporary = path + "." + randomUUID();
  try {
    writeFileSync(temporary,bytes,{flag:"wx",mode,flush:true});
    chmodSync(temporary,mode);
    renameSync(temporary,path);
  } finally { rmSync(temporary,{force:true}); }
}

function safeTarget(relativePath, createParents = false) {
  const parts = relativePath.split("/");
  assert(parts.every(p => p && p!=="." && p!==".." && !p.includes("\\")), "程序文件路径无效。");
  let dir = root;
  for (const part of parts.slice(0,-1)) {
    dir = join(dir,part);
    if (!existsSync(dir) && createParents) mkdirSync(dir,{mode:0o700});
    if (existsSync(dir)) ensureDirectory(dir);
  }
  return join(root,...parts);
}

function scan(dir) {
  const records = [];
  function visit(current) {
    for (const item of readdirSync(current,{withFileTypes:true})) {
      if (item.name === ".DS_Store") continue;
      const path = join(current,item.name);
      if (item.isDirectory()) visit(path);
      else if (item.isFile()) records.push(relative(dir,path));
      else throw Error("分发目录中出现意外文件类型。");
    }
  }
  visit(dir);
  return records.sort();
}

function state() {
  ensureDirectory(root);
  const path = join(root,receiptName);
  if (!existsSync(path) || !lstatSync(path).isFile()) throw Error("安装位置已有其他文件。请保留原目录并核对位置。");
  const record = JSON.parse(readFileSync(path,"utf8"));
  assert(record.format==="mailaster-public-1" && record.files && typeof record.files==="object", "安装记录无效。");
  for (const [name, hashes] of Object.entries(record.files)) {
    safeTarget(name);
    assert(Array.isArray(hashes) && hashes.length && hashes.every(h=>/^[a-f0-9]{64}$/.test(h)), "文件校验记录无效。");
  }
  return record;
}

function save(record,base=root) {
  atomicFile(join(base,receiptName), JSON.stringify(record,null,2)+"\n",0o600);
}

function plugin(action,codex) {
  const options = [realpathSync(join(root,"helpers/manage-codex-plugin.mjs")),action,"--market",join(root,"codex-marketplace"),"--codex",codex];
  if (action==="enable") options.push("--bin",join(root,"bin/mailaster"));
  run(join(root,"runtime/node"),options, {failure:action==="enable" ?
    "程序文件已就位。Codex 插件安装尚未完成；请更新或打开桌面版，重新运行 install.command。" :
    "Codex 插件移除未完成。程序已保留，请修正后重跑卸载入口。"});
}

async function prepare(source,node,license,stage) {
  const archive = join(source,"distribution",archiveName);
  assert.equal(hash(readFileSync(archive)),packageDigest,"产品包 SHA-256 不符。");
  const place=(from,name,mode)=>{
    const dest=join(stage,name);
    mkdirSync(dirname(dest),{recursive:true,mode:0o700});
    copyFileSync(from,dest);
    chmodSync(dest,mode);
  };
  run("/usr/bin/tar",["-xzf",archive,"-C",stage]);
  place(node,"runtime/node",0o755);
  place(license,"runtime/LICENSE",0o644);
  assert.equal(hash(readFileSync(join(stage,"runtime/node"))),nodeDigest,"复制的 Node 摘要不符。");
  const helperDir=join(source,"scripts/public-macos");
  for (const file of ["管理邮箱.command","卸载 MailAster.command"]) place(join(helperDir,file),file,0o755);
  place(join(helperDir,"mailaster"),"bin/mailaster",0o755);
  place(join(helperDir,"find-codex.sh"),"helpers/find-codex.sh",0o644);
  place(currentFile,"helpers/install.mjs",0o644);
  place(join(source,"scripts/manage-codex-plugin.mjs"),"helpers/manage-codex-plugin.mjs",0o644);
  const template=join(source,"codex-marketplace");
  for (const name of scan(template)) place(join(template,name),join("codex-marketplace",name),0o644);
  // Generate the actual registration before recording its digest. The plugin
  // helper also checks this entry before registering the local marketplace.
  const mcpFile=join(stage,signatureFile);
  const {launcherConfig}=await import(pathToFileURL(join(stage,"helpers/manage-codex-plugin.mjs")));
  let previous;
  if (existsSync(root)) {
    const saved=state().files[signatureFile];
    const path=safeTarget(signatureFile);
    if (saved && existsSync(path)) {
      assert(lstatSync(path).isFile(),"插件配置必须是普通文件。");
      const bytes=readFileSync(path);
      assert(saved.includes(hash(bytes)),"原插件配置有变动，请先核对安装目录。");
      previous=JSON.parse(bytes).mcpServers.mailaster.env;
    }
  }
  writeFileSync(mcpFile,launcherConfig(join(root,"bin/mailaster"),process.env,previous));
  run(join(stage,"bin/mailaster"),["--help"],{stdio:"ignore",env:{PATH:"/usr/bin:/bin",HOME:process.env.HOME,
    MAILASTER_CONFIG_DIR:stage,MAILASTER_LOG_DIR:stage,MAILASTER_DOWNLOAD_DIR:stage},failure:"MailAster 无法启动，请核对 macOS、芯片与运行时。"});
}

async function install(source,node,license,codex,stage) {
  await prepare(source,node,license,stage);
  const paths=scan(stage);
  const files=Object.fromEntries(paths.map(name=>[name,[hash(readFileSync(join(stage,name)))]]));
  const previous=existsSync(root) ? state() : undefined;
  if (!previous) {
    save({format:"mailaster-public-1",files},stage);
    renameSync(stage,root);
  } else {
    // Check collisions before changing any file. Keep old and new digests in
    // the journal until success so a stopped upgrade can resume.
    const pending={...previous.files};
    for (const name of paths) {
      const dest=safeTarget(name);
      if (existsSync(dest)) {
        assert(lstatSync(dest).isFile(),"安装位置存在目录或符号链接冲突。");
        const actual=hash(readFileSync(dest));
        const known=previous.files[name] ?? [];
        if (!known.includes(actual) && !files[name].includes(actual)) throw Error("已安装的文件被单独改动，请先核对："+name);
      }
      pending[name]=[...new Set([...(pending[name]??[]),...files[name]])];
    }
    save({format:"mailaster-public-1",files:pending});
    for (const name of paths) {
      const dest=safeTarget(name,true), from=join(stage,name), mode=lstatSync(from).mode & 0o777;
      if (!existsSync(dest) || hash(readFileSync(dest))!==files[name][0]) atomicFile(dest,readFileSync(from),mode);
      else if ((lstatSync(dest).mode & 0o777)!==mode) chmodSync(dest,mode);
    }
    save({format:"mailaster-public-1",files:{...previous.files,...files}});
  }
  plugin("enable",codex);
  // Record a canonical formatting change made by the plugin manager.
  const record=state();
  record.files[signatureFile]=[hash(readFileSync(safeTarget(signatureFile)))];
  save(record);
  console.log("MailAster 已安装。请在 Codex 新聊天中说「列出 MailAster 已绑定的邮箱」。");
  console.log("首次绑定请双击 "+join(root,"管理邮箱.command"));
  console.log("卸载入口："+join(root,"卸载 MailAster.command"));
}

function uninstall(codex) {
  assert.equal(realpathSync(currentFile),realpathSync(join(root,"helpers/install.mjs")),"请使用已安装的卸载入口。");
  const record=state();
  plugin("disable",codex);
  const directories=new Set();
  let retained=0;
  for (const [name,hashes] of Object.entries(record.files)) {
    const dest=safeTarget(name);
    for (let dir=dirname(dest);dir!==root;dir=dirname(dir)) directories.add(dir);
    if (!existsSync(dest)) continue;
    const info=lstatSync(dest);
    if (!info.isFile() || !hashes.includes(hash(readFileSync(dest)))) { retained++; continue; }
    unlinkSync(dest);
  }
  unlinkSync(join(root,receiptName));
  const emptyOnly=path=>{try {rmdirSync(path);}catch(err){if(!["ENOENT","ENOTEMPTY","EEXIST"].includes(err.code))throw err;}};
  for (const dir of [...directories].sort((a,b)=>b.length-a.length)) emptyOnly(dir);
  emptyOnly(root);
  console.log("MailAster 程序已卸载。账号、钥匙串和已下载的附件均已保留。");
  if (retained || existsSync(root)) console.log("安装目录中另有自行添加或改动的文件，已保留。");
}

async function main() {
  const [action,...args]=process.argv.slice(2);
  assert(process.platform==="darwin" && isAbsolute(process.env.HOME??""),"请在 macOS 当前用户下运行。");
  assert(action==="install" ? args.length===4 : action==="uninstall" && args.length===1,"安装参数无效。");
  assert(args.every(isAbsolute),"安装组件需要绝对路径。");
  process.umask(0o077);
  const parent=dirname(root);
  mkdirSync(parent,{recursive:true});
  ensureDirectory(parent);
  const lock=join(parent,".mailaster-public-install.lock");
  run("/usr/bin/shlock",["-p",String(process.pid),"-f",lock],{stdio:"ignore",failure:"已有 MailAster 安装或卸载任务在运行。"});
  const tag=".mailaster-stage-owner";
  let stage;
  try {
    // A killed installer cannot run finally. Recover its own marked staging
    // directories under the same lock, without touching other local files.
    for (const item of readdirSync(parent,{withFileTypes:true})) {
      if (!item.isDirectory() || !/^\.mailaster-public-stage-[a-zA-Z0-9]{6}$/.test(item.name)) continue;
      const old=join(parent,item.name), mark=join(old,tag);
      if (lstatSync(old).uid===process.getuid() && existsSync(mark) && lstatSync(mark).isFile() &&
          readFileSync(mark,"utf8")==="mailaster-public-stage-v1") rmSync(old,{recursive:true,force:true});
    }
    if (action==="install") {
      stage=mkdtempSync(join(parent,".mailaster-public-stage-"));
      writeFileSync(join(stage,tag),"mailaster-public-stage-v1",{mode:0o600,flag:"wx"});
      const payload=join(stage,"payload");
      mkdirSync(payload,{mode:0o700});
      await install(...args,payload);
    } else uninstall(args[0]);
  } finally {
    if (stage) rmSync(stage,{recursive:true,force:true});
    if (existsSync(lock) && readFileSync(lock,"utf8").trim()===String(process.pid)) unlinkSync(lock);
  }
}

if (process.argv[1] && resolve(process.argv[1])===currentFile) {
  try {await main();} catch (err) {console.error(err.message);process.exitCode=1;}
}
