import { createHash } from "node:crypto";
import type { ImapFlow } from "imapflow";
import type { Transporter } from "nodemailer";
import { describe, expect, it, vi } from "vitest";
import { matchesAppendedDraft, observeDraftDecorations } from "../../src/providers/draft-append.js";
import { ImapProvider } from "../../src/providers/imap.js";
import { buildRawMimeMessage } from "../../src/providers/mime.js";

const id = "Message-ID: <d19369fb-787f-4420-b3cd-253470ccbba4@mailaster.local>\r\n";
const mime = Buffer.concat([Buffer.from(id), buildRawMimeMessage({
  from: "sender@example.com", to: ["to@example.com"], cc: ["cc@example.com"], bcc: ["bcc@example.com"],
  replyTo: "reply@example.com", inReplyTo: "<p@example.com>", references: "<root@example.com>",
  subject: "draft", body: "body",
  attachments: [{ filename: "receipt.txt", mimeType: "text/plain", data: Buffer.from("sample") }],
})]);

describe("draft APPEND diagnostics", () => {
  it("only reports fixed header names, physical shapes and closing-boundary line-break counts", () => {
    const prefix = "X-QQ-MID: private-value\r\n\tfolded\r\nX-QQ-PrivateName: other-private-value\r\n";
    const report = observeDraftDecorations(prefix + mime.toString("latin1") + "\r\n\r\n");
    expect(report).toMatchObject({
      prefix: [{ name: "x-qq-mid", folded: true, printable: true }, { name: "other-qq", folded: false }],
      closingBoundaryCrlfs: 3,
    });
    expect(JSON.stringify(report)).not.toMatch(/private|folded\\r|sample|example\.com/i);
    expect(observeDraftDecorations(mime.toString("latin1")).closingBoundaryCrlfs).toBe(1);
    expect(observeDraftDecorations(mime.toString("latin1") + "unobserved epilogue")).toMatchObject({ closingBoundaryCrlfs: null });
  });

  it("identifies the observed storage field and keeps unrecognized names private", () => {
    const sample = (first: string) => observeDraftDecorations(first + ": secret-value\r\n"
      + "X-QQ-Mid: secret-value\r\nX-QQ-SSF: secret-value\r\n" + mime.toString("latin1"));
    expect(sample("X-QQ-IMAP").prefix?.[0].name).toBe("x-qq-imap");
    expect(sample("X-QQ-LocalTag").prefix?.[0].name).toBe("other-qq");
    expect(sample("X-QQ-OverlongPrivateFieldName01234").prefix?.[0].name).toBe("other-qq");
    expect(JSON.stringify(sample("X-QQ-LocalTag"))).not.toMatch(/secret-value/);
  });
});

describe("IMAP draft APPEND readback", () => {
  const padding = Buffer.from("\r\n\r\n");
  const padded = (source: Buffer) => Buffer.concat([source, padding]);
  const qq = ["X-QQ-IMAP: local-storage", "X-QQ-MID: local-id", "X-QQ-SSF: local-metadata"];
  const decorate = (lines: string[], body = mime) => Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n"), body, padding]);

  it("accepts one folded Received trace on 163 before the identical generated MIME", () => {
    const prepend = (field: string, rest = mime) => Buffer.concat([Buffer.from(field + "\r\n"), rest]);
    const first = "Received: from host.example.com";
    const by = "\tby storage.example.com with IMAP;";
    const when = " Tue, 01 Dec 2026 12:01:00 +0800";
    const trace = [first, by, when].join("\r\n");
    expect(matchesAppendedDraft(mime, prepend(trace), "163.com")).toBe(true);
    expect(matchesAppendedDraft(mime, prepend([first.padEnd(998, "x"), by.padEnd(998, "x"), when].join("\r\n")), "163.com")).toBe(true);
    for (const domain of ["qq.com", "m.fudan.edu.cn", "163.com.example.com", undefined]) {
      expect(matchesAppendedDraft(mime, prepend(trace), domain)).toBe(false);
    }
    for (const field of [
      first, "Received:\r\n" + by, first + "\r\n\t ", first + "\n" + by, first + "\r" + by,
      first + "\r\n\r\n" + by, first + "\r\n" + by.trim(), "X-Received: synthetic\r\n" + by,
      trace + "\r\n" + trace, trace + "\r\nFrom: other@example.com", trace + "\r\n Cc: other@example.com",
      trace + "\r\n \tMessage-ID:<other@example.com>", first + "\r\n by host\x00name",
      first + "\r\n by café", first.padEnd(999, "x") + "\r\n" + by, first + "\r\n" + by.padEnd(999, "x"),
      first + ("\r\n" + by.padEnd(998, "x")).repeat(9),
    ]) {
      expect(matchesAppendedDraft(mime, prepend(field), "163.com")).toBe(false);
    }
    for (const token of [id.trimEnd(), "to@example.com", "Subject: draft", "body", "receipt.txt", "c2FtcGxl"]) {
      const changed = Buffer.from(mime.toString("latin1").replace(token, token + "x"), "latin1");
      expect(matchesAppendedDraft(mime, prepend(trace, changed), "163.com"), token).toBe(false);
    }
    expect(matchesAppendedDraft(mime, prepend(trace, padded(mime)), "163.com")).toBe(false);
    const withoutGeneratedId = mime.subarray(Buffer.byteLength(id));
    expect(matchesAppendedDraft(withoutGeneratedId, prepend(trace, withoutGeneratedId), "163.com")).toBe(false);
  });

  it("accepts one printable X-QQ-MID only on personal QQ when the rest is byte-identical", () => {
    const withMid = (field: string, rest = mime) => Buffer.concat([Buffer.from(field + "\r\n"), rest]);
    const mid = "X-QQ-MID: synthetic-id";
    expect(matchesAppendedDraft(mime, withMid(mid), "qq.com")).toBe(true);
    const longest = "X-QQ-MID:".padEnd(998, "x");
    expect(matchesAppendedDraft(mime, withMid(longest), "qq.com")).toBe(true);
    for (const domain of ["m.fudan.edu.cn", "163.com", "example.com", "qq.com.example.com", undefined]) {
      expect(matchesAppendedDraft(mime, withMid(mid), domain)).toBe(false);
    }
    for (const field of [
      "X-QQ-MID:", "X-QQ-MID:   ", "X-QQ-MID:\t", "X-QQ-MID: bad\x00value", "X-QQ-MID: 非ASCII",
      longest + "x", mid + "\r\n continuation", mid + "\r\n" + mid, mid + "\r\nTo: other@example.com",
      "X-QQ-SSF: local", "X-QQ-MID-Suffix: other", "From: other@example.com",
    ]) {
      expect(matchesAppendedDraft(mime, withMid(field), "qq.com"), field).toBe(false);
    }
    for (const token of [id.trimEnd(), "to@example.com", "Subject: draft", "body", "c2FtcGxl"]) {
      const changed = Buffer.from(mime.toString("latin1").replace(token, token + "x"), "latin1");
      expect(matchesAppendedDraft(mime, withMid(mid, changed), "qq.com"), token).toBe(false);
    }
    expect(matchesAppendedDraft(mime, withMid(mid, padded(mime)), "qq.com")).toBe(false);
    const withoutGeneratedId = mime.subarray(Buffer.byteLength(id));
    expect(matchesAppendedDraft(withoutGeneratedId, withMid(mid, withoutGeneratedId), "qq.com")).toBe(false);
  });

  it("recognizes exactly the three observed QQ storage fields on the QQ and Fudan presets", () => {
    for (const domain of ["qq.com", "m.fudan.edu.cn"]) {
      expect(matchesAppendedDraft(mime, decorate(qq), domain)).toBe(true);
    }
    for (const domain of ["163.com", "example.com", "qq.com.example.com"]) {
      expect(matchesAppendedDraft(mime, decorate(qq), domain)).toBe(false);
    }
    for (const fields of [
      [qq[1], qq[0], qq[2]], [qq[0], qq[0], qq[2]], qq.slice(1), [...qq, "X-QQ-IMAP: duplicate"],
      ["X-QQ-Other: value", ...qq.slice(1)], [qq[0], "X-QQ-MID: line\r\n continued", qq[2]],
      [qq[0], qq[1], "X-QQ-SSF:\t"], [qq[0], qq[1], "X-QQ-SSF: nonascii-é"],
      [qq[0], qq[1], "X-QQ-SSF: bad\u0000value"], [qq[0], qq[1], "X-QQ-SSF: " + "a".repeat(1000)],
    ]) {
      expect(matchesAppendedDraft(mime, decorate(fields), "m.fudan.edu.cn")).toBe(false);
    }
    const divergent = Buffer.from(mime.toString("latin1").replace("to@example.com", "other@example.com"), "latin1");
    expect(matchesAppendedDraft(mime, decorate(qq, divergent), "m.fudan.edu.cn")).toBe(false);
  });

  it("accepts two extra empty lines after the writer's final multipart delimiter", () => {
    expect(matchesAppendedDraft(mime, mime)).toBe(true);
    expect(matchesAppendedDraft(mime, padded(mime))).toBe(true);
  });

  it("fingerprints every stored byte for the final review, including a tolerated epilogue", async () => {
    const provider = new ImapProvider({} as ImapFlow, {} as Transporter, "sender@example.com");
    const saved = padded(mime);
    const read = vi.spyOn(provider, "readDraftSource").mockResolvedValue(saved);
    const fingerprint = await provider.draftFingerprint("draft-id");
    expect(fingerprint).toBe(createHash("sha256").update(saved).digest("hex"));
    read.mockResolvedValue(mime);
    expect(await provider.draftFingerprint("draft-id")).not.toBe(fingerprint);
  });

  it("keeps even a single change inside the headers, body, attachment or boundary significant", () => {
    for (const token of ["sender@", "to@", "cc@", "bcc@", "reply@", "<p@", "<root@", "Subject: draft",
      id.trimEnd(), "text/plain", "receipt.txt", "c2FtcGxl", "body", 'boundary="']) {
      const original = mime.toString("latin1");
      expect(original).toContain(token);
      const changed = Buffer.from(original.replace(token, token + "x"), "latin1");
      expect(matchesAppendedDraft(mime, padded(changed)), token).toBe(false);
    }
  });

  it("rejects additional data, different amounts of padding, and padding within a plain or HTML body", () => {
    for (const ending of ["\r\n", "\r\n\r\n\r\n", " \r\n\r\n", "\n\n", "\r\n\r\nprivate"]) {
      expect(matchesAppendedDraft(mime, Buffer.concat([mime, Buffer.from(ending)]))).toBe(false);
    }
    for (const html of [true, false]) {
      const single = Buffer.concat([Buffer.from(id), buildRawMimeMessage({
        to: [], subject: "", body: "body\r\n\r\n--fake--\r\n", html,
      })]);
      expect(matchesAppendedDraft(single, padded(single))).toBe(false);
    }
  });

  it("preserves unknown, duplicate identity, and delivery headers as real differences", () => {
    for (const line of ["X-QQ-Unrecognized: value", "X-Unrecognized: value", "From: sender@example.com",
      "To: to@example.com", "Message-ID: <another@example.com>", "Reply-To: reply@example.com",
      "Resent-To: someone@example.com", "Content-Type: text/plain", "Return-Path: <>"]) {
      const extra = Buffer.from(line + "\r\n");
      expect(matchesAppendedDraft(mime, Buffer.concat([extra, mime, padding])), line).toBe(false);
    }
  });
});
