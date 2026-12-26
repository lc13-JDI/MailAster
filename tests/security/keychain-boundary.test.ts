import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { keychain } from "../../src/auth/keychain.js";
import { presetConfig } from "../../src/auth/presets.js";

describe("macOS credential boundary", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(process.cwd(), "临时文件_凭据边界_")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("an ordinary Node process cannot request a Keychain value or a local input window", async () => {
    const config = { ...presetConfig("qq", "synthetic@qq.com"), accountId: "synthetic" };
    await expect(keychain.read("synthetic-reference", config)).rejects.toThrow(/installed MailAster macOS executable/);
    await expect(keychain.authorizeUpgrade("alias","synthetic-reference",config)).rejects.toThrow(/installed MailAster macOS executable/);
    await expect(keychain.prompt("alias", "qq")).rejects.toThrow(/installed MailAster macOS executable/);
  });

  it.skipIf(process.platform !== "darwin")("binds a synthetic native record to its account, preset and login in memory", () => {
    const test = join(dir, "binding-check");
    const source = `
      #import "keychain-binding.h"
      int main(void) { @autoreleasepool {
        NSDictionary *binding = @{@"accountId":NSUUID.UUID.UUIDString, @"preset":@"qq", @"email":@"a@example.com"};
        NSDictionary *record = @{@"binding":binding, @"password":@"synthetic"};
        if (!recordMatchesBinding(record, binding)) return 1;
        NSMutableDictionary *campus = [binding mutableCopy];
        campus[@"preset"] = @"fudan-mail";
        NSDictionary *campusRecord = @{@"binding":[campus copy], @"password":@"synthetic"};
        if (!recordMatchesBinding(campusRecord, campus)) return 2;
        campus[@"preset"] = @"fudan";
        if (recordMatchesBinding(campusRecord, campus)) return 3;
        NSDictionary *others = @{@"accountId":NSUUID.UUID.UUIDString, @"preset":@"163", @"email":@"b@example.com"};
        for (NSString *field in others) {
          NSMutableDictionary *alternate = [binding mutableCopy];
          alternate[field] = others[field];
          if (recordMatchesBinding(record, alternate)) return 1;
        }
        return 0;
      } }
    `;
    const compiled = spawnSync("/usr/bin/clang", ["-fobjc-arc", "-framework", "Foundation", "-I", resolve("native"), "-x", "objective-c", "-", "-o", test], {
      input: source, encoding: "utf8",
    });
    expect(compiled.status, compiled.stderr).toBe(0);
    expect(spawnSync(test).status).toBe(0);
  });

  it.skipIf(process.platform !== "darwin")("disables Keychain interaction before each operation and reports fixed failure categories", () => {
    const test = join(dir, "quiet-check");
    const compiled = spawnSync("/usr/bin/clang", ["-fobjc-arc", "-framework", "Cocoa", "-framework", "Security",
      resolve("tests/security/noninteractive-keychain.m"), "-o", test], { encoding: "utf8" });
    expect(compiled.status, compiled.stderr).toBe(0);
    const result = spawnSync(test, { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  });

  it.skipIf(process.platform !== "darwin")("runs help and lists only the isolated account over sealed stdio", async () => {
    const executable = resolve("dist/mailaster");
    writeFileSync(join(dir, "accounts.json"), JSON.stringify({
      accounts: { "synthetic-test": { provider: "imap", preset: "qq", email: "synthetic@example.com" } },
    }));
    const env = { PATH: "/usr/bin:/bin", MAILASTER_NODE: process.execPath,
      MAILASTER_CONFIG_DIR: dir, MAILASTER_LOG_DIR: dir, NODE_OPTIONS: "--mailaster-ignored-fixture" };
    const help = spawnSync(executable, ["--help"], { encoding: "utf8", env });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("mailaster account add");
    const client = new Client({ name: "codex", version: "1" }, {capabilities:{
      elicitation:{form:{}}, extensions:{"io.modelcontextprotocol/ui":{mimeTypes:["text/html;profile=mcp-app"]}}
    }});
    try {
      await client.connect(new StdioClientTransport({ command: executable, env, stderr: "pipe" }));
      expect(client.getServerVersion()?.name).toBe("mailaster");
      const result = await client.callTool({ name: "list_accounts", arguments: {} });
      expect(result.content).toEqual([{ type: "text", text: "- **synthetic-test** (qq) [chat review required]" }]);
      const names = (await client.listTools()).tools.map(t => t.name);
      expect(names).toContain("create_draft");
      expect(names).not.toContain("review_interaction");
      expect(names).not.toContain("submit_internal");
      expect((await client.listResources()).resources).toEqual([]);
      expect((await client.callTool({name:"review_interaction",arguments:{approved:true}})).isError).toBe(true);
      expect(names).not.toContain("authenticate");
      expect(names).not.toContain("authorize_upgrade");
      expect(names).not.toContain("authorize-upgrade");
    } finally { await client.close(); }
  }, 15000);

  it.skipIf(process.platform !== "darwin")("refuses a changed worker before invoking Node", () => {
    copyFileSync("dist/mailaster", join(dir, "mailaster"));
    writeFileSync(join(dir, "mailaster-worker.cjs"), "// inert fixture bytes");
    const result = spawnSync(join(dir, "mailaster"), ["--help"], { encoding: "utf8" });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/integrity/);
    expect(existsSync(resolve("dist/mailaster-keychain"))).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("refuses a signed system binary that is not the exact Node build", () => {
    const result = spawnSync(resolve("dist/mailaster"), ["--help"], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin", MAILASTER_NODE: "/usr/bin/true", MAILASTER_CONFIG_DIR: dir },
    });
    expect(result.status).toBe(125);
    expect(result.stderr).toMatch(/verify the pinned Node/);
  });
});
