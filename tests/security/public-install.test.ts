import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("validates the actual public tarball and the frozen launcher's minimum macOS release", () => {
  const archive = "distribution/mailaster-0.1.0-dev.8.tgz";
  const bytes = readFileSync(archive);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const install = readFileSync("install.command","utf8");
  expect(install).toContain("pkg_sha="+digest);
  expect(readFileSync("distribution/SHA256SUMS","utf8")).toContain(digest);
  expect(statSync("install.command").mode & 0o111).toBe(0o111);
  const launcher = execFileSync("tar",["-xzOf",archive,"package/dist/mailaster"]);
  expect(launcher.readUInt32LE(0)).toBe(0xfeedfacf);
  let minOS = 0;
  for (let pos=32, i=0; i<launcher.readUInt32LE(16); i++) {
    if (launcher.readUInt32LE(pos)===0x32) minOS=launcher.readUInt32LE(pos+12);
    pos+=launcher.readUInt32LE(pos+4);
  }
  expect(minOS).toBe(26 << 16);
  expect(install).toContain(" -ge 26 ");
});

it("keeps CLI data, logs and downloads in the chosen home and passes arguments unchanged", () => {
  const dir=mkdtempSync(join(tmpdir(),"mailaster public cli "));
  try {
    mkdirSync(join(dir,"bin"));mkdirSync(join(dir,"package/dist"),{recursive:true});
    const launcher=join(dir,"bin/mailaster");copyFileSync("scripts/public-macos/mailaster",launcher);
    writeFileSync(join(dir,"package/dist/mailaster"),
      '#!/bin/sh\nprintf "%s\\n" "$MAILASTER_NODE" "$MAILASTER_CONFIG_DIR" "$MAILASTER_LOG_DIR" "$MAILASTER_DOWNLOAD_DIR" "$@"\n',
      {mode:0o755});
    const env={HOME:dir, PATH:"/usr/bin:/bin"};
    const run=(extra:Record<string,string>)=>spawnSync("/bin/bash",[launcher,"two words","*.json"],{env:{...env,...extra},encoding:"utf8"});
    const first=run({});expect(first.status).toBe(0);
    expect(first.stdout.trim().split("\n")).toEqual([join(realpathSync(dir),"runtime/node"),join(dir,".mailaster"),join(dir,".mailaster"),join(dir,"Downloads/mailaster"),"two words","*.json"]);
    const second=run({MAILASTER_CONFIG_DIR:join(dir,"Mailbox data"),MAILASTER_LOG_DIR:join(dir,"Log"),MAILASTER_DOWNLOAD_DIR:join(dir,"Files")});
    expect(second.stdout.trim().split("\n").slice(1,4)).toEqual([join(dir,"Mailbox data"),join(dir,"Log"),join(dir,"Files")]);
    expect(run({MAILASTER_CONFIG_DIR:"relative"}).status).not.toBe(0);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
