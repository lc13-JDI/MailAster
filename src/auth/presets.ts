import type { AccountConfig, ImapAccountConfig } from "../accounts.js";

const presets = {
  qq: { domain: "qq.com", host: "imap.qq.com", smtpHost: "smtp.qq.com" },
  fudan: { domain: "m.fudan.edu.cn", host: "imap.exmail.qq.com", smtpHost: "smtp.exmail.qq.com" },
  "fudan-mail": { domain: "fudan.edu.cn", host: "mail.fudan.edu.cn" },
  "163": { domain: "163.com", host: "imap.163.com", smtpHost: "smtp.163.com" },
} as const;

export type Preset = keyof typeof presets;
export const presetChoices = "<qq|fudan|fudan-mail|163>";

export function isPreset(value: string): value is Preset {
  return Object.hasOwn(presets, value);
}

export function isIncomingOnly(config?: AccountConfig): boolean {
  return config?.provider === "imap" && config.preset === "fudan-mail";
}

export function presetConfig(preset: string, email: string): ImapAccountConfig {
  if (!isPreset(preset)) throw new Error(`Choose a mailbox preset ${presetChoices}.`);
  const service = presets[preset];
  const { domain, host } = service;
  const parts = email.trim().split("@");
  if (parts.length !== 2 || !/^[A-Za-z0-9_.+-]+$/.test(parts[0]) || parts[1].toLowerCase() !== domain) {
    throw new Error(`This preset requires an address at @${domain}.`);
  }
  return {
    provider: "imap", preset, email: parts[0] + "@" + domain, host, port: 993,
    ...("smtpHost" in service ? { smtpHost: service.smtpHost, smtpPort: 465, approval: "external" as const } : {}),
  };
}

export function verifyPreset(config: ImapAccountConfig): void {
  if (!config.preset || !config.accountId || !config.credentialRef || config.unlinking) {
    throw new Error("This account needs a local binding. Run mailaster account reauth <alias>.");
  }
  const pinned = presetConfig(config.preset, config.email);
  if (config.host !== pinned.host || config.smtpHost !== pinned.smtpHost ||
      config.port !== pinned.port || config.smtpPort !== pinned.smtpPort) {
    throw new Error("Account endpoints differ from the local provider preset. Rebind the account.");
  }
}
