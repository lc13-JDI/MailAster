import { it, expect } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRecipients } from "../src/batch.js";
it("reads an explicit UTF-8 list without accepting links, hidden fields, or silently dropping errors", () => {
  const dir = mkdtempSync("临时文件_名单_"),
    file = join(dir, "list.txt");
  try {
    writeFileSync(file, "a@example.com\n\nb@example.com\r\n");
    expect(readRecipients(file)).toEqual(["a@example.com", "b@example.com"]);
    symlinkSync("list.txt", join(dir, "link.txt"));
    expect(() => readRecipients(join(dir, "link.txt"))).toThrow();
    writeFileSync(file, "a@example.com\nBcc: person@example.com");
    expect(() => readRecipients(file)).toThrow(/2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
