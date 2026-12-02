import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const account = {accountId:"5dba0f7d-c60a-4f07-b9fa-7852f40cf04c",preset:"qq",email:"synthetic-publisher@example.com"};
const ref = "786a7b09-9845-47c1-81d1-c4decf20cdfd";
const serviceSource = resolve("tests/security/publisher-keychain-fixture.m");

function worker(operation:"create"|"verify") {
  const request = operation === "create"
    ? {op:"create",ref,binding:account,password:"synthetic-record-fixture"}
    : {op:"authorize-upgrade",alias:"fixture",ref,binding:account};
  return Buffer.from(`
    const fs = require("node:fs");
    const message = Buffer.from(JSON.stringify(${JSON.stringify(request)}));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length);
    fs.writeSync(3, Buffer.concat([length, message]));
    function read(n) {
      const buffer = Buffer.alloc(n);
      for (let pos = 0; pos < n;) {
        const got = fs.readSync(3,buffer,pos,n-pos,null);
        if (!got) process.exit(80);
        pos += got;
      }
      return buffer;
    }
    const data = JSON.parse(read(read(4).readUInt32BE()).toString());
    if (data.value === ${operation === "create" ? "true" : '"already-accessible"'}) process.stdout.write("${operation}-ok");
    else if (["keychain-access-denied","keychain-interaction-required"].includes(data.error)) process.stdout.write("denied");
    else process.exit(81);
  `);
}

// This queries only the preference list and default reference, never items;
// the concrete paths are hashed in memory and omitted from every test result.
function preferenceDigest() {
  const out = createHash("sha256");
  for (const action of ["list-keychains","default-keychain"]) {
    const v = spawnSync("/usr/bin/security",[action,"-d","user"],{
      env:{...process.env,LC_ALL:"C"},stdio:["ignore","pipe","pipe"],
    });
    if (v.error || v.signal) throw Error("Cannot establish keychain preference baseline.");
    const absent = action === "default-keychain" && v.status === 1 && v.stdout.length === 0 &&
      v.stderr.toString("utf8").trim() === "security: SecKeychainCopyDomainDefault user: A default keychain could not be found.";
    if (v.status !== 0 && !absent) throw Error("Cannot establish keychain preference baseline.");
    out.update(action).update(absent ? "\0absent\0" : "\0present\0").update(v.stdout).update("\0");
  }
  return out.digest("hex");
}

it.skipIf(process.platform !== "darwin")("upgrades independently signed workers through one publisher's native Keychain identity", () => {
  const dir = mkdtempSync(join(process.cwd(),"临时文件_发布者钥匙串_"));
  chmodSync(dir,0o700);
  const db = join(dir,"synthetic-archive.keychain-db");
  const owner = generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const foreign = generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const password = randomUUID();
  const nodeInfo = spawnSync("/usr/bin/codesign",["-d","--verbose=3",process.execPath],{encoding:"utf8"}).stderr;
  const nodeHash = /^CDHash=([a-f0-9]{40})$/m.exec(nodeInfo)?.[1];
  function build(subdir:string,key:KeyObject) {
    const folder = join(dir,subdir);
    mkdirSync(folder);
    const binary = join(folder,"mailaster");
    const jwk = key.export({format:"jwk"});
    const point = Buffer.concat([Buffer.of(4),Buffer.from(jwk.x!,"base64url"),Buffer.from(jwk.y!,"base64url")]);
    const encoded = [...point].map(x => "0x"+x.toString(16).padStart(2,"0")).join(",");
    execFileSync("/usr/bin/clang",["-fobjc-arc","-framework","Cocoa","-framework","Security","-DMAILASTER_LAUNCHER",
      "-DMAILASTER_PUBLISHER_POINT="+encoded,'-DNODE_CDHASH="'+nodeHash+'"','-DFIXTURE_KEYCHAIN_PATH="'+db+'"',
      '-DFIXTURE_KEYCHAIN_PASSWORD="'+password+'"',"native/launcher.m",serviceSource,"-o",binary],{stdio:"pipe"});
    execFileSync("/usr/bin/codesign",["--force","--sign","-","--options","runtime","--identifier","org.example.mailaster.publisher-fixture",binary],{stdio:"pipe"});
    return folder;
  }
  function installWorker(folder:string,code:Buffer,key:KeyObject) {
    writeFileSync(join(folder,"mailaster-worker.cjs"),code);
    writeFileSync(join(folder,"mailaster-worker.sig"),sign("sha256",code,key));
  }
  function run(folder:string,args:string[],expected:string) {
    const r = spawnSync(join(folder,"mailaster"),args,{
      env:{PATH:"/usr/bin:/bin",MAILASTER_NODE:process.execPath,HOME:process.env.HOME,
        CFFIXED_USER_HOME:process.env.CFFIXED_USER_HOME,TMPDIR:process.env.TMPDIR},
      stdio:["ignore","pipe","pipe"],encoding:"utf8",timeout:15000,
    });
    expect(r.status,"isolated publisher fixture process (72/73/74 indicate database setup or unlock)").toBe(0);
    expect(r.stdout).toBe(expected);
  }
  try {
    expect(nodeHash && nodeInfo.includes("TeamIdentifier=HX7739G8FX")).toBeTruthy();
    const before = preferenceDigest();
    const first = build("v1",owner.publicKey), second = join(dir,"v2");
    mkdirSync(second);
    copyFileSync(join(first,"mailaster"),join(second,"mailaster"));
    const outsider = build("different-publisher",foreign.publicKey);
    expect(readFileSync(join(first,"mailaster")).equals(readFileSync(join(second,"mailaster")))).toBe(true);
    expect(readFileSync(join(first,"mailaster")).equals(readFileSync(join(outsider,"mailaster")))).toBe(false);
    const creating = worker("create"), checking = worker("verify");
    expect(creating.equals(checking)).toBe(false);
    installWorker(first,creating,owner.privateKey);
    installWorker(second,checking,owner.privateKey);
    installWorker(outsider,checking,foreign.privateKey);
    run(first,["fixture-create"],"create-ok");
    const checkOnly = ["account","authorize-upgrade","fixture","--check-only"];
    run(second,checkOnly,"verify-ok");
    run(outsider,checkOnly,"denied");
    run(second,checkOnly,"verify-ok");
    expect(preferenceDigest()).toBe(before);
  } finally { rmSync(dir,{recursive:true,force:true}); }
},30_000);
