import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

it.skipIf(process.platform !== "darwin")("executes two signed workers under the identical launcher and refuses wrong signatures, payloads and keys", () => {
  const dir = mkdtempSync(join(tmpdir(),"mailaster-publisher-fixture-"));
  try {
    const signer = generateKeyPairSync("ec", {namedCurve:"P-256"});
    const other = generateKeyPairSync("ec", {namedCurve:"P-256"});
    const pub = signer.publicKey.export({type:"spki",format:"pem"}).toString();
    const binDir = join(dir,"dist");
    mkdirSync(binDir);
    const js = join(binDir,"server.js"), worker = join(binDir,"mailaster-worker.cjs"),
      sig = join(binDir,"mailaster-worker.sig"), bin = join(binDir,"mailaster");
    const script = resolve("scripts/build-native.mjs");
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^MAILASTER_(?:SIGN_|PUBLISHER_|WORKER_SIGNATURE$)/.test(name)));
    const env = { ...cleanEnv, MAILASTER_SIGN_MODE:"local-publisher",MAILASTER_PUBLISHER_PUBLIC_KEY:pub,MAILASTER_WORKER_SIGNATURE:join(dir,"fixture.der") };
    const run = () => spawnSync(bin, [], {encoding:"utf8",env:{MAILASTER_NODE:process.execPath,PATH:dirname(process.execPath),
      MAILASTER_CONFIG_DIR:dir,MAILASTER_LOG_DIR:dir,MAILASTER_PUBLISHER_PUBLIC_KEY:other.publicKey.export({type:"spki",format:"pem"}).toString()}});
    const launchers:Buffer[] = [], requirements:string[] = [];
    const workers:Buffer[] = [], signatures:Buffer[] = [];
    for (const value of ["first", "second"]) {
      // The dependency keeps the real worker licensing/build path exercised.
      writeFileSync(js, 'import qp from "libqp"; export async function run(){ console.log(qp.encode(Buffer.from("' + value + '")).toString()); }');
      execFileSync(process.execPath,[script,binDir,"--worker-only"],{env:cleanEnv,stdio:"pipe"});
      const bytes=readFileSync(worker), signature=sign("sha256",bytes,signer.privateKey);
      writeFileSync(env.MAILASTER_WORKER_SIGNATURE,signature);
      execFileSync(process.execPath,[script,binDir],{env,stdio:"pipe"});
      launchers.push(readFileSync(bin)); workers.push(bytes); signatures.push(signature);
      requirements.push(execFileSync("/usr/bin/codesign",["-d","-r-",bin],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim());
      const started=run();expect(started.status,started.stderr).toBe(0);expect(started.stdout.trim()).toBe(value);
    }
    expect(workers[0].equals(workers[1])).toBe(false);
    expect(launchers[0].equals(launchers[1])).toBe(true);
    expect(requirements[0]).toBe(requirements[1]);
    const registered=join(dir,"registered-host");
    writeFileSync(registered,launchers[0],{mode:0o755});
    const reuse={...env,MAILASTER_PUBLISHER_HOST:registered,
      MAILASTER_PUBLISHER_HOST_SHA256:createHash("sha256").update(launchers[0]).digest("hex")};
    execFileSync(process.execPath,[script,binDir],{env:reuse,stdio:"pipe"});
    expect(readFileSync(bin).equals(launchers[0])).toBe(true);
    for (const supplied of [{...reuse,MAILASTER_PUBLISHER_HOST_SHA256:"0".repeat(64)}, {...reuse,MAILASTER_PUBLISHER_HOST:""}]) {
      expect(()=>execFileSync(process.execPath,[script,binDir],{env:supplied,stdio:"pipe"})).toThrow();
    }
    const refused = () => {const p=run();expect(p.status,p.stderr).toBe(125);expect(p.stdout).toBe("");expect(p.stderr).toMatch(/integrity/);};
    writeFileSync(sig,signatures[0]);refused();
    writeFileSync(sig,sign("sha256",workers[1],other.privateKey));refused();
    writeFileSync(sig,Buffer.from([0]));refused();
    rmSync(sig);refused();
    writeFileSync(env.MAILASTER_WORKER_SIGNATURE,signatures[0]);
    expect(()=>execFileSync(process.execPath,[script,binDir],{env,stdio:"pipe"})).toThrow();
    expect(readFileSync(bin).equals(launchers[1])).toBe(true);
  } finally {rmSync(dir,{recursive:true,force:true});}
},30000);
