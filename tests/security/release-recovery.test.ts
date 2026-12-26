import { expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { signNative } from "../../scripts/sign-native.mjs";

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

it.skipIf(process.platform!=="darwin")("resumes from the exact original package after either host registration file is missing", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),"mailaster-release-recovery-")));
  try {
    const scripts=join(dir,"scripts"), output=join(dir,"artifacts/local-publisher"), state=join(dir,".local/share/mailaster-publisher");
    for (const p of [scripts,output,state,join(dir,"package/dist")]) mkdirSync(p,{recursive:true,mode:0o700});
    const version="0.0.1-dev.1", pkg=join(dir,"package");
    writeFileSync(join(dir,"package.json"),JSON.stringify({version}));
    for (const n of ["build-local-release.mjs","publisher-worker.mjs","sign-native.mjs"]) copyFileSync(resolve("scripts",n),join(scripts,n));
    const worker=Buffer.from("console.log('synthetic worker');");
    const pack=join(scripts,"pack-local.mjs");
    const prepare=(data:Buffer)=>writeFileSync(pack,`import fs from 'node:fs';if(process.argv[2]!=='--prepare-worker')throw Error('expected reuse of original package');fs.writeFileSync(process.argv[3],Buffer.from('${data.toString("base64")}','base64'));`);
    prepare(worker);
    // Override only the Node test process's homedir() result. The test uses no
    // real launcher, publisher, OS credentials or home directory.
    const fakeOS=join(dir,"test-os.mjs");
    writeFileSync(fakeOS,`import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';os.homedir=()=>${JSON.stringify(dir)};syncBuiltinESMExports();`);
    const keys=generateKeyPairSync("ec",{namedCurve:"P-256"}), pub=keys.publicKey.export({format:"pem",type:"spki"});
    const jwk=keys.publicKey.export({format:"jwk"});
    const marker=Buffer.concat([Buffer.from("MailAster P256 publisher v1\0"),Buffer.from([4]),Buffer.from(jwk.x!,"base64url"),Buffer.from(jwk.y!,"base64url")]);
    const host=join(pkg,"dist/mailaster"), signature=sign("sha256",worker,keys.privateKey);
    execFileSync("/usr/bin/clang",["-x","c","-","-o",host],{input:`__attribute__((used)) static const unsigned char p[]={${Array.from(marker)}}; int main(void){return 0;}`});
    const adHoc=signNative(host,{mode:"adhoc"});
    const bin=readFileSync(host), hash=sha(bin);
    const signing={...adHoc,workerVerification:"local-publisher",launcherSha256:hash,publisherSpkiSha256:sha(keys.publicKey.export({type:"spki",format:"der"}))};
    writeFileSync(join(pkg,"dist/mailaster-worker.cjs"),worker);
    writeFileSync(join(pkg,"dist/mailaster-worker.sig"),signature);
    writeFileSync(join(pkg,"package.json"),JSON.stringify({name:"mailaster",version,bin:{mailaster:"dist/mailaster"},mailasterBuild:{signing}}));
    const archive=join(output,"mailaster-"+version+".tgz");
    execFileSync("/usr/bin/tar",["-czf",archive,"package"],{cwd:dir});
    writeFileSync(join(state,"public.pem"),pub,{mode:0o600});
    // The original launcher rejects the fourth preset. Keep its registration
    // intact for dev.12 installations, even during an interrupted upgrade.
    const legacy=join(state,"mailaster-host"), legacyPin=join(state,"host.sha256");
    writeFileSync(legacy,"original launcher");
    writeFileSync(legacyPin,sha(readFileSync(legacy))+"\n");
    const registered=join(state,"mailaster-host-v2"), pin=join(state,"host-v2.sha256");
    writeFileSync(registered,bin,{mode:0o700});
    const run=(action="sign")=>spawnSync(process.execPath,["--import",fakeOS,join(scripts,"build-local-release.mjs"),action],{encoding:"utf8"});
    const first=run();expect(first.status,first.stderr).toBe(0);
    expect(readFileSync(pin,"utf8").trim()).toBe(hash);
    rmSync(registered);const second=run();expect(second.status,second.stderr).toBe(0);
    expect(readFileSync(registered).equals(bin)).toBe(true);
    expect(existsSync(join(state,"publisher"))).toBe(false);
    const original=readFileSync(archive);
    const reuse=run("reuse");
    expect(reuse.status,reuse.stderr).toBe(0);
    expect(readFileSync(archive).equals(original)).toBe(true);
    expect(readFileSync(legacy,"utf8")).toBe("original launcher");
    expect(readFileSync(legacyPin,"utf8").trim()).toBe(sha(readFileSync(legacy)));
    // A new version with no prior signature must stop before creating or
    // invoking any signing tool, even when run in an interactive terminal.
    writeFileSync(join(dir,"package.json"),JSON.stringify({version:"0.0.1-dev.2"}));
    prepare(Buffer.from("new worker"));
    const missing=run("reuse");
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain(sha(Buffer.from("new worker")));
    expect(existsSync(join(state,"publisher"))).toBe(false);
    expect(existsSync(join(output,"mailaster-0.0.1-dev.2.tgz"))).toBe(false);
    writeFileSync(join(dir,"package.json"),JSON.stringify({version}));
    expect(run("reuse").stderr).toContain("different worker");
    prepare(worker);
    writeFileSync(pin,"0".repeat(64)+"\n");
    expect(run().status).toBe(1);expect(readFileSync(pin,"utf8").trim()).toBe("0".repeat(64));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it.skipIf(process.platform!=="darwin")("rejects a normal development archive before installing or reading any existing account", () => {
  const dir=mkdtempSync(join(tmpdir(),"mailaster-setup-mode-"));
  try {
    mkdirSync(join(dir,"package"));writeFileSync(join(dir,"package/package.json"),JSON.stringify({
      name:"mailaster",version:"0.0.0-dev.1",bin:{mailaster:"dist/mailaster"},mailasterBuild:{signing:{mode:"adhoc",identifier:"io.github.lc13-jdi.mailaster"}},
    }));
    const archive=join(dir,"dev.tgz");execFileSync("/usr/bin/tar",["-czf",archive,"package"],{cwd:dir});
    const program=join(dir,"setup.sh");
    // Even a regression can only reach this fixture's temp directories and npm stub.
    writeFileSync(program,readFileSync("scripts/setup-acceptance-macos.sh","utf8").replace('base="$HOME/.mailaster-acceptance"','base="$TEST_ACCEPTANCE_BASE"'));
    const sentinel=join(dir,"npm-ran");writeFileSync(join(dir,"npm"),'#!/bin/sh\ntouch "$TEST_NPM_SENTINEL"\nexit 19\n',{mode:0o755});
    const env={...process.env,PATH:dir+":"+process.env.PATH,MAILASTER_CONFIG_DIR:join(dir,"synthetic-config"),TEST_ACCEPTANCE_BASE:join(dir,"suite"),TEST_NPM_SENTINEL:sentinel};
    for (const shell of ["/bin/sh","/bin/zsh"]) {
      const pty = [
        "import os, pty, subprocess, sys", "master, slot = pty.openpty()",
        "child = subprocess.Popen(sys.argv[1:], stdin=slot, stdout=slot, stderr=slot)", "os.close(slot)",
        "while True:", "    try: chunk = os.read(master, 4096)", "    except OSError: break",
        "    if not chunk: break", "    sys.stdout.buffer.write(chunk)", "os.close(master)", "sys.exit(child.wait())",
      ].join("\n");
      const p=spawnSync("python3",["-c",pty,shell,program,archive],{env,encoding:"utf8",timeout:5000});
      expect(p.stdout,p.stderr).toContain("真实账号验收需要固定启动器");expect(existsSync(sentinel)).toBe(false);
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it("validates both exact, already accepted receipts before any native account probe", () => {
  const dir=mkdtempSync(join(tmpdir(),"mailaster-original-receipts-"));
  try {
    const pkg=join(dir,"package"), dist=join(pkg,"dist"), config=join(dir,"config"), result=join(dir,"results");
    mkdirSync(dist,{recursive:true});mkdirSync(config);mkdirSync(result);
    const log=join(dir,"probes"),bin=join(dist,"mailaster");
    const json=(p:string,v:unknown)=>writeFileSync(p,JSON.stringify(v),{mode:0o600});
    writeFileSync(bin,'#!/bin/sh\nprintf "%s\\n" "$*" >> "$TEST_PROBE_LOG"\nexit 1\n',{mode:0o755});
    writeFileSync(join(dist,"mailaster-worker.cjs"),"synthetic");writeFileSync(join(dist,"mailaster-worker.sig"),"synthetic");
    json(join(pkg,"package.json"),{name:"mailaster",bin:{mailaster:"dist/mailaster"},mailasterBuild:{signing:{
      identifier:"io.github.lc13-jdi.mailaster",workerVerification:"local-publisher",launcherSha256:sha(readFileSync(bin)),
    }}});
    const archive=join(dir,"package.tgz");execFileSync("/usr/bin/tar",["-czf",archive,"package"],{cwd:dir});
    const digest=sha(readFileSync(archive));
    const members=["qq","fudan","163"].map(preset=>({alias:"accept-"+preset,preset,accountId:preset,email:preset+"@example.com"}));
    json(join(config,"accounts.json"),{accounts:Object.fromEntries(members.map(m=>[m.alias,{provider:"imap",...m}]))});
    json(join(config,"internal-sending.json"),{version:1,members});
    const scope=sha(Buffer.from(JSON.stringify(members)));
    const routes=[["qq-fudan",0,1,"12345678"],["fudan-qq",1,0,"abcd1234"]] as const;
    const run=()=>spawnSync(process.execPath,[resolve("scripts/verify-original-archives.mjs"),bin,config,archive,digest,result],{encoding:"utf8",env:{...process.env,TEST_PROBE_LOG:log}});
    for (const [name,who,peer,id] of routes) {
      json(join(config,"acceptance-"+name+"-archive.json"),{id,scope});
      const d=join(config,"submissions",id);mkdirSync(d,{recursive:true});
      const status={id,account:members[who].alias,accountId:members[who].accountId,accountEmail:members[who].email,
        status:"accepted",accepted:[members[peer].email],rejected:[],archiveMode:"server"};
      json(join(d,"status.json"),status);
      if (who===0) {
        const p=run();expect(p.status).toBe(1);expect(p.stderr).toContain("原始 SMTP 接受回执");expect(existsSync(log)).toBe(false);
      } else {
        json(join(d,"status.json"),{...status,status:"unknown"});const p=run();
        expect(p.status).toBe(1);expect(existsSync(log)).toBe(false);json(join(d,"status.json"),status);
      }
    }
    const checked=run();expect(checked.status).toBe(1);expect(readFileSync(log,"utf8").trim().split("\n")).toHaveLength(3);
    const report=JSON.parse(readFileSync(join(result,"原信归档核验.json"),"utf8"));expect(report.routes).toEqual({});
  } finally {rmSync(dir,{recursive:true,force:true});}
});
