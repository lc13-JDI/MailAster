import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountManager, type ImapAccountConfig } from "../src/accounts.js";
import { checkBoundAccount, runAccountCli } from "../src/account-cli.js";
import { presetConfig, verifyPreset } from "../src/auth/presets.js";
import { connectionFailure } from "../src/auth/imap-connection.js";

describe("local account binding", () => {
  const secret = "SYNTHETIC-SECRET-MARKER";
  const status = { imap: "ok", smtp: "ok", folderStatus: "ok", folders: [], capabilities: [] };
  const deps = {
    keychain: { prompt: vi.fn(), read: vi.fn(), create: vi.fn(), remove: vi.fn(), authorizeUpgrade: vi.fn() },
    probe: vi.fn(), print: vi.fn(),
  };
  let dir: string, manager: AccountManager;
  beforeEach(() => {
    vi.resetAllMocks();
    dir = mkdtempSync(join(tmpdir(), "mailaster-binding-"));
    manager = new AccountManager(dir);
    deps.keychain.prompt.mockResolvedValue({ username: "synthetic@qq.com", password: secret });
    deps.probe.mockResolvedValue(status);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("binds the university mailbox independently of Fudan Cloud, using IMAP only", async () => {
    const incoming = { ...status, smtp: "disabled" };
    deps.probe.mockResolvedValue(incoming);
    deps.keychain.prompt.mockResolvedValue({ username: "mailaster-fixture@FUDAN.EDU.CN", password: secret });
    expect(await runAccountCli(["add", "campus", "fudan-mail"], manager, deps)).toBe(0);
    const bound = manager.getAccount("campus") as ImapAccountConfig;
    expect(bound).toMatchObject({ preset: "fudan-mail", email: "mailaster-fixture@fudan.edu.cn", host: "mail.fudan.edu.cn", port: 993 });
    expect(bound).not.toHaveProperty("smtpHost");
    expect(bound).not.toHaveProperty("smtpPort");
    expect(() => verifyPreset(bound)).not.toThrow();
    for (const change of [{ host: "imap.exmail.qq.com" }, { port: 143 }, { smtpHost: "mail.fudan.edu.cn", smtpPort: 465 }]) {
      expect(() => verifyPreset({ ...bound, ...change })).toThrow(/endpoints/);
    }
    for (const email of ["a@m.fudan.edu.cn", "a@fudan.edu.cn.example.com", "a@@fudan.edu.cn"]) {
      expect(() => presetConfig("fudan-mail", email)).toThrow();
    }
    expect(await runAccountCli(["check", "campus"], manager, deps)).toBe(0);
    expect(await runAccountCli(["reauth", "campus"], manager, deps)).toBe(0);
    expect(await runAccountCli(["reauth", "campus", "fudan"], manager, deps)).toBe(1);
    deps.probe.mockResolvedValueOnce({ ...incoming, imap: "authentication rejected" });
    expect(await runAccountCli(["add", "other", "fudan-mail"], manager, deps)).toBe(1);
    expect(manager.listAccounts()).not.toHaveProperty("other");
    deps.keychain.prompt.mockResolvedValue({ username: "synthetic@m.fudan.edu.cn", password: secret });
    expect(await runAccountCli(["add", "cloud", "fudan"], manager, deps)).toBe(1);
    expect(JSON.stringify(deps.print.mock.calls)).not.toContain(secret);
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).not.toContain(secret);
  });

  it("isolates two QQ logins across checks, failed and successful rotations, and removal", async () => {
    const first = { username: "mailaster-fixture-first@qq.com", password: secret + "-first" };
    const second = { username: "mailaster-fixture-second@qq.com", password: secret + "-second" };
    const rotated = { ...first, password: secret + "-rotated" };
    const records = new Map<string, { accountId?: string; email: string; preset?: string; password: string }>();
    function lookup(ref: string, config: ImapAccountConfig) {
      const item = records.get(ref);
      if (!item || item.accountId !== config.accountId || item.email !== config.email || item.preset !== config.preset) {
        throw new Error("Fixture credential binding mismatch");
      }
      return item;
    }
    deps.keychain.create.mockImplementation(async (ref, password, config) => {
      if (records.has(ref)) throw new Error("Duplicate fixture reference");
      records.set(ref, { accountId: config.accountId, email: config.email, preset: config.preset, password });
      return true;
    });
    deps.keychain.read.mockImplementation(async (ref, config) => lookup(ref, config).password);
    deps.keychain.remove.mockImplementation(async (ref, config) => {
      lookup(ref, config);
      return records.delete(ref);
    });
    deps.keychain.prompt.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValue(rotated);
    const run = (...args: string[]) => runAccountCli(args, new AccountManager(dir), deps);
    async function check(alias: string, credentials: typeof first) {
      expect(await run("check", alias)).toBe(0);
      expect(deps.probe).toHaveBeenLastCalledWith(expect.objectContaining({ email: credentials.username, preset: "qq" }), credentials);
    }

    expect(await run("add", "first", "qq")).toBe(0);
    expect(await run("add", "second", "qq")).toBe(0);
    const accounts = new AccountManager(dir).listAccounts();
    const { first: oldFirst, second: originalSecond } = accounts;
    if (oldFirst.provider !== "imap" || originalSecond.provider !== "imap") throw new Error("Expected two IMAP bindings");
    expect(oldFirst.accountId).toBeTruthy();
    expect(originalSecond.accountId).toBeTruthy();
    expect(oldFirst.accountId).not.toBe(originalSecond.accountId);
    expect(oldFirst.credentialRef).not.toBe(originalSecond.credentialRef);
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).not.toContain(secret);
    await check("first", first);
    await check("second", second);
    const previousProbes = deps.probe.mock.calls.length;
    await expect(checkBoundAccount({ ...oldFirst, credentialRef: originalSecond.credentialRef }, deps)).rejects.toThrow("Fixture credential binding mismatch");
    expect(deps.probe).toHaveBeenCalledTimes(previousProbes);

    for (const failure of [{ smtp: "rejected" }, { imap: "rejected" }]) {
      deps.probe.mockResolvedValueOnce({ ...status, ...failure });
      expect(await run("reauth", "first")).toBe(1);
    }
    expect(new AccountManager(dir).listAccounts()).toEqual(accounts);
    expect(deps.keychain.create).toHaveBeenCalledTimes(2);
    await check("first", first);
    await check("second", second);

    expect(await run("reauth", "first")).toBe(0);
    const updated = new AccountManager(dir).listAccounts();
    expect(updated.first).toMatchObject({ accountId: oldFirst.accountId, email: first.username });
    expect(updated.second).toEqual(originalSecond);
    if (updated.first.provider !== "imap") throw new Error("Expected the rotated IMAP binding");
    expect(updated.first.credentialRef).not.toBe(oldFirst.credentialRef);
    expect([...records.keys()].sort()).toEqual([originalSecond.credentialRef, updated.first.credentialRef].sort());
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).not.toContain(secret);
    await check("first", rotated);
    await check("second", second);

    expect(await run("remove", "first")).toBe(0);
    expect(new AccountManager(dir).listAccounts()).toEqual({ second: originalSecond });
    expect([...records.keys()]).toEqual([originalSecond.credentialRef]);
    expect(await run("check", "first")).toBe(1);
    await check("second", second);
    expect(readFileSync(join(dir, "accounts.json"), "utf8")).not.toContain(secret);
    expect(JSON.stringify(deps.print.mock.calls)).not.toContain(secret);
  });
  it("authorizes the selected existing credential for this executable without rotating or exposing it", async () => {
    const config = { ...presetConfig("qq","synthetic@qq.com"),accountId:"aa",credentialRef:"ref-a" };
    manager.changeBinding("first",undefined,config);
    manager.changeBinding("second",undefined,{...config,accountId:"bb",credentialRef:"ref-b"});
    const original = readFileSync(join(dir,"accounts.json"));
    deps.keychain.authorizeUpgrade.mockResolvedValueOnce("access-approved").mockResolvedValueOnce("already-accessible");
    const run = (...args:string[]) => runAccountCli(args,manager,deps);
    expect(await run("authorize-upgrade","first")).toBe(0);
    expect(await run("authorize-upgrade","first","--check-only")).toBe(0);
    expect(deps.keychain.authorizeUpgrade.mock.calls).toEqual([["first",config.credentialRef,config],["first",config.credentialRef,config]]);
    deps.keychain.authorizeUpgrade.mockRejectedValueOnce(new Error("macOS Keychain operation was cancelled."));
    expect(await run("authorize-upgrade","first")).toBe(1);
    expect(await run("authorize-upgrade","first","--unknown")).toBe(1);
    expect(deps.keychain.authorizeUpgrade).toHaveBeenCalledTimes(3);
    expect(readFileSync(join(dir,"accounts.json"))).toEqual(original);
    for (const unavailable of [deps.keychain.read,deps.keychain.prompt,deps.keychain.create,deps.keychain.remove,deps.probe]) {
      expect(unavailable).not.toHaveBeenCalled();
    }
    expect(JSON.stringify(deps.print.mock.calls)).not.toMatch(/@|ref-a|ref-b/);
  });
  it("pins exact provider domains and endpoints before using the keychain", () => {
    for (const [preset, address, host] of [["qq","a@qq.com","imap.qq.com"],["fudan","a@m.fudan.edu.cn","imap.exmail.qq.com"],["163","a@163.com","imap.163.com"]]) {
      expect(presetConfig(preset,address)).toMatchObject({ host, port: 993, smtpPort: 465 });
    }
    for (const email of ["a@fudan.edu.cn", "a@m.fudan.edu.cn.example.com", "a@@m.fudan.edu.cn"]) expect(() => presetConfig("fudan",email)).toThrow();
    const config = { ...presetConfig("qq","a@qq.com"), accountId: "id", credentialRef: "ref" };
    expect(() => verifyPreset({ ...config, smtpHost: "example.com" })).toThrow(/endpoints/);
    expect(connectionFailure({ code: "CERT_HAS_EXPIRED", message: secret })).toMatch(/TLS certificate/);
  });
  it("keeps a verified new binding when the previous credential cannot be removed silently", async () => {
    await runAccountCli(["add", "first", "qq"], manager, deps);
    const old = manager.getAccount("first");
    if (old.provider !== "imap") throw new Error("Expected an IMAP binding");
    deps.keychain.remove.mockRejectedValueOnce(new Error("interaction required"));
    expect(await runAccountCli(["reauth", "first"], manager, deps)).toBe(0);
    const current = new AccountManager(dir).getAccount("first");
    expect(current).toMatchObject({ accountId: old.accountId, retiredCredentialRefs: [old.credentialRef] });
    expect(deps.keychain.prompt).toHaveBeenCalledTimes(2);
    expect(deps.print.mock.calls.flat().join(" ")).toMatch(/cleanup pending/i);
  });
  it("detects conflicting changes by two independent processes", () => {
    const other = new AccountManager(dir);
    const config = presetConfig("qq","a@qq.com");
    manager.changeBinding("chosen",undefined,config);
    expect(() => other.changeBinding("chosen",undefined,config)).toThrow(/changed/);
  });
});
