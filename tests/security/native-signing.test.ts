import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signingPolicy, signNative, verifyNative } from "../../scripts/sign-native.mjs";

const identity = "b".repeat(40);
const team = "ABCDE12345";
const local = { MAILASTER_SIGN_MODE:"local", MAILASTER_SIGN_IDENTITY:identity, MAILASTER_SIGN_CERT_SHA256:"c".repeat(64) };

it("requires an explicit complete stable identity and separates local, Apple and ad-hoc builds", () => {
  expect(signingPolicy({}).mode).toBe("adhoc");
  for (const env of [
    {MAILASTER_SIGN_IDENTITY:identity}, {MAILASTER_SIGN_MODE:""}, {MAILASTER_SIGN_MODE:"unrecognised"},
    {...local, MAILASTER_SIGN_IDENTITY:"-"}, {...local, MAILASTER_SIGN_CERT_SHA256:""},
    {...local, MAILASTER_SIGN_TEAM_ID:team}, {...local, MAILASTER_SIGN_KEYCHAIN:"relative.keychain"},
    {MAILASTER_SIGN_MODE:"apple-development",MAILASTER_SIGN_IDENTITY:identity},
  ]) expect(() => signingPolicy(env)).toThrow();
  const first = signingPolicy(local);
  expect(first.requirement).toContain('certificate leaf = H"'+identity+'"');
  for (const mode of ["developer-id","apple-development"]) {
    const env = {MAILASTER_SIGN_MODE:mode,MAILASTER_SIGN_IDENTITY:identity,MAILASTER_SIGN_TEAM_ID:team};
    const apple = signingPolicy(env);
    expect(apple.requirement).toContain("anchor apple generic");
    expect(apple.requirement).toContain(team);
    expect(apple.requirement).toContain(mode==="developer-id" ? "100.6.1.13" : "100.6.1.12");
    expect(signingPolicy({...env,MAILASTER_SIGN_IDENTITY:"a".repeat(40)}).requirement).toBe(apple.requirement);
  }
});

it.skipIf(process.platform!=="darwin")("verifies an actual hardened ad-hoc binary and rejects it in the stable modes", () => {
  const dir=mkdtempSync(join(tmpdir(),"mailaster-sign-test-"));
  try {
    const bin=join(dir,"mailaster");
    const compile=spawnSync("/usr/bin/clang",["-x","c","-","-o",bin],{input:"int main(void) {return 0;}",encoding:"utf8"});
    expect(compile.status,compile.stderr).toBe(0);
    const adhoc=signingPolicy({});
    signNative(bin,adhoc);
    expect(verifyNative(bin,adhoc).mode).toBe("adhoc");
    for (const policy of [signingPolicy(local),signingPolicy({MAILASTER_SIGN_MODE:"developer-id",MAILASTER_SIGN_IDENTITY:identity,MAILASTER_SIGN_TEAM_ID:team})]) {
      execFileSync("/usr/bin/csreq",["-r","=designated => "+policy.requirement,"-t"]);
      expect(()=>verifyNative(bin,policy)).toThrow();
    }
    const other=join(dir,"other"); copyFileSync(bin,other);
    execFileSync("/usr/bin/codesign",["--force","--sign","-","--options","runtime","--identifier","org.example.other",other],{stdio:"pipe"});
    expect(()=>verifyNative(other,adhoc)).toThrow();
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it.skipIf(process.platform!=="darwin")("keeps the original file when the explicitly requested signing keychain is unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(),"mailaster-sign-missing-"));
  try {
    const path = join(dir,"mailaster");
    const compile = spawnSync("/usr/bin/clang",["-x","c","-","-o",path],{input:"int main(void) {return 0;}",encoding:"utf8"});
    expect(compile.status,compile.stderr).toBe(0);
    const before = readFileSync(path);
    const policy = signingPolicy({...local,MAILASTER_SIGN_KEYCHAIN:join(dir,"missing.keychain-db")});
    expect(() => signNative(path,policy)).toThrow();
    expect(readFileSync(path).equals(before)).toBe(true);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
