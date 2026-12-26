import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

it("distinguishes the two Fudan services in the installed menu and plugin catalog", () => {
  const menu = readFileSync("scripts/public-macos/管理邮箱.command", "utf8");
  expect(menu).toContain("2 复旦大学云邮箱");
  expect(menu).toContain("4 复旦大学电子邮箱");
  expect(menu).toMatch(/2\) preset=fudan;;.*3\) preset=163;;.*4\) preset=fudan-mail;;/);
  expect(menu).toContain('account authorize-upgrade "$alias"');
  const plugin = JSON.parse(readFileSync("codex-marketplace/plugins/mailaster/.codex-plugin/plugin.json", "utf8"));
  expect(plugin.interface.longDescription).toContain("@fudan.edu.cn");
  expect(plugin.interface.longDescription).toContain("标为已读");
  expect(plugin.interface.longDescription).toContain("暂不支持发信");
});

it("validates the actual public tarball and the frozen launcher's minimum macOS release", () => {
  const archive = "distribution/mailaster-0.1.0-dev.13.tgz";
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

// Exercise the shipped reconciliation code in a temporary module. Only the
// external prepare/plugin boundaries are replaced. No package or Codex runs.
describe("public installer file reconciliation", () => {
  let temp: string, home: string, target: string;
  const pluginConfig = "codex-marketplace/plugins/mailaster/.mcp.json";
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const receipt = () => JSON.parse(readFileSync(join(target,".public-install.json"),"utf8")).files;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(),"mailaster-reconciliation-"));
    home = join(temp,"empty home");
    target = join(home,"Library/Application Support/MailAster");
    mkdirSync(dirname(target),{recursive:true});
    const original = readFileSync("scripts/public-macos/install.mjs","utf8");
    writeFileSync(join(temp,"fixture.mjs"),original + `
      export async function applyFixture(stage, stopBefore) {
        prepare = async () => {};
        plugin = () => {};
        run = () => { throw Error("Unexpected external command"); };
        const write = atomicFile;
        atomicFile = (path, ...args) => {
          if (stopBefore && path === join(root, stopBefore)) throw Error("fixture-interrupted");
          return write(path, ...args);
        };
        await install(null, null, null, null, stage);
      }
    `);
    writeFileSync(join(temp,"run.mjs"), `
      import { applyFixture } from "./fixture.mjs";
      const [stage, stop] = process.argv.slice(2);
      await applyFixture(stage, stop);
    `);
  });
  afterEach(() => rmSync(temp,{recursive:true,force:true}));

  function apply(files: Record<string,string>, stopBefore = "") {
    const stage = mkdtempSync(join(temp,"payload-"));
    for (const [name, value] of Object.entries({[pluginConfig]:"{}\n", ...files})) {
      const path = join(stage,name);
      mkdirSync(dirname(path),{recursive:true});
      writeFileSync(path,value);
    }
    return spawnSync(process.execPath,[join(temp,"run.mjs"),stage,stopBefore],{
      env:{HOME:home,TMPDIR:temp,PATH:""},encoding:"utf8",timeout:5000,
    });
  }

  it("reapplies identical managed files without replacing them or adopting a user's extra file", () => {
    const files = {"one":"v1","sub/two":"v1"};
    const first = apply(files);
    expect(first.status,first.stderr).toBe(0);
    const original = statSync(join(target,"one"),{bigint:true});
    writeFileSync(join(target,"mine.txt"),"keep");
    const repeated = apply(files);
    expect(repeated.status,repeated.stderr).toBe(0);
    const same = statSync(join(target,"one"),{bigint:true});
    expect([same.ino,same.mtimeNs]).toEqual([original.ino,original.mtimeNs]);
    expect(readFileSync(join(target,"mine.txt"),"utf8")).toBe("keep");
    expect(Object.keys(receipt()).sort()).toEqual([...Object.keys(files),pluginConfig].sort());
  });

  it("resumes from the installer's own pending receipt after one update has been applied", () => {
    const first = apply({one:"old",two:"old"});
    expect(first.status,first.stderr).toBe(0);
    const newer = {one:"new",two:"new"};
    const stopped = apply(newer,"two");
    expect(stopped.status).toBe(1);
    expect(stopped.stderr).toContain("fixture-interrupted");
    expect(readFileSync(join(target,"one"),"utf8")).toBe("new");
    expect(readFileSync(join(target,"two"),"utf8")).toBe("old");
    expect(receipt().one).toEqual([digest("old"),digest("new")]);
    expect(receipt().two).toEqual([digest("old"),digest("new")]);
    const resumed = apply(newer);
    expect(resumed.status,resumed.stderr).toBe(0);
    expect(readFileSync(join(target,"two"),"utf8")).toBe("new");
    expect(receipt().one).toEqual([digest("new")]);
    expect(receipt().two).toEqual([digest("new")]);
  });

  it("stops before updating any file or receipt when an incoming path collides with a user's file", () => {
    const first = apply({one:"old"});
    expect(first.status,first.stderr).toBe(0);
    const previous = readFileSync(join(target,".public-install.json"));
    writeFileSync(join(target,"zzz"),"mine");
    const collided = apply({one:"new",zzz:"distribution"});
    expect(collided.status).toBe(1);
    expect(collided.stderr).toContain("已安装的文件被单独改动，请先核对：zzz");
    expect(readFileSync(join(target,"one"),"utf8")).toBe("old");
    expect(readFileSync(join(target,"zzz"),"utf8")).toBe("mine");
    expect(readFileSync(join(target,".public-install.json"))).toEqual(previous);
  });
});

it("keeps previous mailbox, log and download paths when upgrading without shell overrides",async()=>{
  const {launcherConfig}=await import("../../scripts/manage-codex-plugin.mjs");
  const previous={ MAILASTER_CONFIG_DIR:"/fixture/original accounts", MAILASTER_LOG_DIR:"/fixture/logs",MAILASTER_DOWNLOAD_DIR:"/fixture/files",OTHER:"discard"};
  const config=JSON.parse(launcherConfig("/fixture/app",{HOME:"/fixture"},previous));
  expect(config.mcpServers.mailaster.env).toEqual({MAILASTER_CONFIG_DIR:previous.MAILASTER_CONFIG_DIR,MAILASTER_LOG_DIR:previous.MAILASTER_LOG_DIR,MAILASTER_DOWNLOAD_DIR:previous.MAILASTER_DOWNLOAD_DIR});
});
