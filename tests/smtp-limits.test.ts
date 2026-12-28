import { describe, it, expect, vi } from "vitest";
import { advertisedSize, smtpLimits } from "../src/auth/smtp-size.js";
import { sendLimits } from "../src/security/attachment-limits.js";
import { sendPrepared } from "../src/providers/delivery.js";

const MiB = 1024 * 1024;
describe("SMTP size policy", () => {
  it("reads positive SIZE extensions only and takes the smaller conflicting limit", () => {
    const reply = "250-server.example.com\r\n250-size 73400320\r\n250 SIZE 31457280\r\n";
    expect(advertisedSize(reply)).toBe(30 * MiB);
    expect(advertisedSize("250-SIZE 10\r\n250-SIZE 0\r\n250 xSIZE 100\r\n")).toBeUndefined();
    expect(advertisedSize("250-mail\r\n250 SIZE\r\n")).toBeUndefined();
    expect(advertisedSize("250-mail\r\n250 SIZE 80MiB\r\n")).toBeUndefined();
  });
  it("limits ordinary cloud files to 50 MiB and accounts for smaller wire sizes", () => {
    expect(sendLimits("fudan", 70 * MiB).attachmentBytes).toBe(50 * MiB);
    expect(sendLimits("fudan", 10 * MiB).attachmentBytes).toBe(7 * MiB);
    expect(sendLimits("qq", 70 * MiB).attachmentBytes).toBe(51 * MiB);
    expect(sendLimits("163", 35 * MiB).attachmentBytes).toBe(25 * MiB);
    expect(sendLimits("163")).toEqual({ attachmentBytes: 25 * MiB, fallback: true });
    expect(sendLimits("qq", 1024).attachmentBytes).toBe(0);
  });
  it("caches per provider and updates after a failed lookup", async () => {
    vi.useFakeTimers();
    try {
      const query = vi
        .fn()
        .mockRejectedValueOnce(Error("temporary"))
        .mockResolvedValueOnce(14 * MiB);
      const get = smtpLimits("163", "smtp.example.com", query);
      expect(await get()).toEqual(await get());
      expect(query).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(300000);
      expect(await get()).toMatchObject({ attachmentBytes: 10 * MiB, fallback: false });
    } finally {
      vi.useRealTimers();
    }
  });
  it("submits the exact MIME size and treats a pre-DATA size refusal as definitive", async () => {
    const sendMail = vi.fn().mockRejectedValue({ code: "EMESSAGE", command: "MAIL FROM" });
    const wire = {
      messageId: "test",
      raw: Buffer.from("测试"),
      envelope: { from: "a@example.com", to: ["b@example.com"] },
    };
    expect((await sendPrepared({ sendMail } as any, wire)).status).toBe("rejected");
    expect(sendMail.mock.calls[0][0].envelope.size).toBe(6);
    expect(wire.envelope).not.toHaveProperty("size");
  });
});

it.each([0, 1, 56, 57, 58, 114, 115, 262145])(
  "preserves %i binary bytes and CRLF wrapping in the SMTP snapshot",
  async (size) => {
    const { buildRawMimeMessage } = await import("../src/providers/mime.js");
    const { prepareDelivery } = await import("../src/providers/delivery.js");
    const data = Buffer.alloc(size, 0xfe),
      from = "a@example.com",
      to = ["b@example.com"];
    const raw = buildRawMimeMessage({
      from,
      to,
      subject: "中文",
      body: "one\ntwo",
      attachments: [{ filename: "材料.bin", mimeType: "application/octet-stream", data }],
    });
    const wire = prepareDelivery(raw, from, to).raw.toString("latin1");
    expect(wire).toContain("one\r\ntwo");
    const encoded = wire.split("Content-Disposition: attachment")[1].split("\r\n\r\n")[1].split("\r\n--")[0];
    expect(encoded).toBe(
      data
        .toString("base64")
        .match(/.{1,76}/g)
        ?.join("\r\n") ?? "",
    );
  },
);
