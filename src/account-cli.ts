import { randomUUID } from "node:crypto";
import { AccountManager, type ImapAccountConfig } from "./accounts.js";
import { keychain } from "./auth/keychain.js";
import { probe } from "./auth/imap-connection.js";
import { presetConfig, verifyPreset } from "./auth/presets.js";

const usage = "mailaster account add <alias> <qq|fudan|163> | reauth <alias> [preset] | authorize-upgrade <alias> [--check-only] | check <alias> | remove <alias>";
const defaultDeps = { keychain, probe, print: (line: string) => console.log(line) };

export async function checkBoundAccount(config: ImapAccountConfig, deps = defaultDeps) {
  verifyPreset(config);
  const password = await deps.keychain.read(config.credentialRef!, config);
  return deps.probe(config, { username: config.email, password });
}

export async function runAccountCli(argv: string[], manager = new AccountManager(), deps = defaultDeps): Promise<number> {
  const [op, alias, presetArg] = argv;
  try {
    if (!alias || !/^[a-zA-Z0-9_-]{1,80}$/.test(alias) || Object.hasOwn(Object.prototype, alias) || argv.length > 3) throw new Error(usage);
    const old = manager.listAccounts()[alias];
    if (op === "add" && old) throw new Error("Alias already in use. Choose a new alias or run reauth.");
    if (op !== "add" && (!old || old.provider !== "imap")) throw new Error("An existing IMAP account alias is required.");
    const previous = old as ImapAccountConfig | undefined;
    if (op === "authorize-upgrade" && previous && (argv.length === 2 || presetArg === "--check-only")) {
      verifyPreset(previous);
      const access = await deps.keychain.authorizeUpgrade(alias, previous.credentialRef!, previous);
      if (access !== "already-accessible" && (access !== "access-approved" || presetArg === "--check-only")) {
        throw new Error("Could not verify Keychain access for this installation.");
      }
      manager.refresh();
      const current = manager.getAccount(alias);
      if (current.provider !== "imap" || current.unlinking || current.accountId !== previous.accountId ||
          current.credentialRef !== previous.credentialRef || current.email !== previous.email || current.preset !== previous.preset) {
        throw new Error("The selected binding changed during the Keychain check.");
      }
      deps.print(JSON.stringify({alias,access}));
      return 0;
    }
    if (op === "check" && previous && !presetArg) {
      const status = await checkBoundAccount(previous, deps);
      deps.print(JSON.stringify({ alias, ...status }));
      return status.imap === "ok" && status.smtp === "ok" ? 0 : 1;
    }
    if (op === "remove" && previous && !presetArg) {
      // A failed Keychain deletion can be retried after restarting. The binding
      // is already disabled for provider creation throughout the cleanup.
      const retiring = { ...previous, unlinking: true };
      manager.changeBinding(alias, previous, retiring);
      for (const ref of [previous.credentialRef, ...(previous.retiredCredentialRefs ?? [])]) {
        if (ref) await deps.keychain.remove(ref, previous);
      }
      manager.changeBinding(alias, retiring);
      deps.print(`Removed ${alias}.`);
      return 0;
    }
    if (op !== "add" && op !== "reauth") throw new Error(usage);
    if (previous?.unlinking) throw new Error("Finish the pending account removal first.");
    const preset = presetArg ?? previous?.preset;
    if (!preset || !["qq", "fudan", "163"].includes(preset)) throw new Error(usage);
    if (previous?.preset && preset !== previous.preset) throw new Error("Choose the account's original preset.");
    const credentials = await deps.keychain.prompt(alias, preset, previous?.email);
    const config: ImapAccountConfig = { ...previous, ...presetConfig(preset, credentials.username), accountId: previous?.accountId ?? randomUUID() };
    if (previous && config.email.toLowerCase() !== previous.email.toLowerCase()) throw new Error("Account identity changed.");
    const status = await deps.probe(config, { ...credentials, username: config.email });
    deps.print(JSON.stringify({ alias, ...status }));
    if (status.imap !== "ok" || status.smtp !== "ok") return 1;
    const ref = randomUUID();
    const retired = [...(previous?.retiredCredentialRefs ?? []), ...(previous?.credentialRef ? [previous.credentialRef] : [])];
    const next = { ...config, credentialRef: ref, retiredCredentialRefs: retired };
    await deps.keychain.create(ref, credentials.password, config);
    try { manager.changeBinding(alias, previous, next); }
    catch (err) { await deps.keychain.remove(ref, config); throw err; }
    const retained: string[] = [];
    for (const oldRef of retired) {
      try { await deps.keychain.remove(oldRef, config); }
      catch { retained.push(oldRef); }
    }
    if (retained.length !== retired.length) manager.changeBinding(alias, next, { ...next, retiredCredentialRefs: retained });
    deps.print(`Bound ${alias}.`);
    if (retained.length) deps.print("Previous Keychain item cleanup pending. The new binding is active.");
    return 0;
  } catch (err) {
    deps.print(err instanceof Error ? err.message : "Account operation failed.");
    return 1;
  }
}
