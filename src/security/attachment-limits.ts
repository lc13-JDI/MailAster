import type { Preset } from "../auth/presets.js";

const MiB = 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 500 * MiB;
// Memory bound for the MIME composer, independent of streamed downloads.
export const MAX_COMPOSE_BYTES = 200 * MiB;
export const DEFAULT_SEND_BYTES = 25 * MiB;

export interface SendLimits {
  attachmentBytes: number;
  messageBytes?: number;
  fallback: boolean;
}

// SMTP SIZE includes headers, the body and MIME transfer encoding.
// 57 bytes produce a 76-character Base64 line followed by CRLF. Reserve
// header space here and check the actual serialized message before SMTP.
export function sendLimits(preset?: Preset, size?: number): SendLimits {
  const messageBytes = size && Number.isSafeInteger(size) && size > 0 ? size : undefined;
  const ceiling = preset === "fudan" ? 50 * MiB : MAX_COMPOSE_BYTES;
  if (!messageBytes) {
    return { attachmentBytes: preset === "fudan" ? ceiling : DEFAULT_SEND_BYTES, fallback: preset !== "fudan" };
  }
  const available = Math.max(0, Math.floor((messageBytes - 4096) / 78) * 57);
  const rounded = available >= MiB ? Math.floor(available / MiB) * MiB : available;
  return { attachmentBytes: Math.min(rounded, ceiling), messageBytes, fallback: false };
}

export class AttachmentLimitError extends Error {
  constructor(limit: number, message = false) {
    const amount = limit % MiB === 0 ? limit / MiB + " MiB" : limit + " 字节";
    super(
      (message ? "编码后整封邮件超过服务器上限 " : "普通附件超过当前可用额度 ") +
        amount +
        "。请减小文件或改用网页版超大附件。",
    );
  }
}
