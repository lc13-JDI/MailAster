import { describe, expect, it } from "vitest";
import type { FetchMessageObject } from "imapflow";
import { mergeHeaderPage } from "../../src/providers/imap-header-page.js";

const flags = new Set(["\\Seen", "\\Answered"]);
const headers = Buffer.from("Message-ID: <sample@example.com>\r\n\r\n");
const first = { seq: 1, uid: 20, flags, headers };
const second = { seq: 2, uid: 40, flags: new Set<string>(), headers: Buffer.from("\r\n") };

// ImapFlow types UID as mandatory, but the parser omits it on a standalone
// "* n FETCH (FLAGS ...)" response from a sequence-number FETCH command.
function merge(rows: Partial<FetchMessageObject>[]) {
  return mergeHeaderPage(rows as FetchMessageObject[], 1, 2);
}

describe("IMAP header page fragments", () => {
  it("combines interleaved matching evidence by sequence and retains UID order", () => {
    const reverseFlags = new Set([...flags].reverse());
    expect(merge([{ seq: 2, headers: second.headers }, { seq: 1, flags: reverseFlags }, { seq: 2, uid: 40, flags: second.flags }, first]))
      .toEqual([second, first]);
  });

  it.each([
    ["conflicting UID", { seq: 1, uid: 21, flags }],
    ["conflicting headers", { seq: 1, headers: second.headers }],
    ["changed deletion flag", { seq: 1, flags: new Set(["\\Deleted"]) }],
    ["out-of-page update", { seq: 3, flags }],
    ["empty fragment", { seq: 1 }],
    ["invalid UID", { seq: 1, uid: 0 }],
    ["duplicate complete response", first],
  ] as const)("rejects a %s", (_name, piece) => {
    expect(() => merge([first, piece, second])).toThrow(/Incomplete or conflicting/);
  });

  it.each(["flags", "uid", "headers"] as const)("rejects a missing %s even when the response count matches", field => {
    const partial: Partial<FetchMessageObject> = { ...first };
    delete partial[field];
    expect(() => merge([partial, second])).toThrow(/Incomplete/);
  });
});
