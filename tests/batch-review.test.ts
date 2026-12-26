import { validateChoice } from "../scripts/probe-choice.mjs";
import { expect, it } from "vitest";
import { planRecipients, checkPrivateCopy } from "../src/batch.js";
it("deduplicates 42 private envelopes and reports duplicates", () => {
  const people = Array.from({ length: 42 }, (_, i) => "person" + i + "@example.com");
  const plan = planRecipients([...people, "PERSON0@example.com"], [], []);
  expect(plan.individual).toBe(true);
  expect(plan.to).toEqual(people);
  expect(plan.duplicates).toBe(1);
  expect(() => planRecipients([...people, "invalid"], [], [])).toThrow();
  expect(() => planRecipients(people, ["copy@example.com"], [], "individual")).toThrow();
  expect(() => checkPrivateCopy(people, ["hi PERSON2@example.com"])).toThrow();
  expect(() => checkPrivateCopy(people, ["<p>person2&#64;example.com</p>"])).toThrow();
  expect(() => checkPrivateCopy(people, [Buffer.from("person2@example.com", "utf16le")])).toThrow();
});
it.each([
  "<span>person2</span><b>@example.com</b>",
  "<p>person2&commat;example&period;com</p>",
  '<a href="mailto:person2%40example.com">联系人</a>',
])("checks addresses in formatted text and mail links: %s", (source) => {
  expect(() => checkPrivateCopy(["person2@example.com"], [source])).toThrow(/batch address/);
});
it("only accepts an explicit operation tied to this review and verbatim edits", () => {
  const change = { action: "accept", content: { decision: "simulate-123", body: "中文\n\n编辑\n" } };
  expect(validateChoice(change, "123")).toBe(change.content.body);
  for (const attempted of [
    undefined,
    true,
    { approved: true },
    { action: "accept" },
    { ...change, action: "decline" },
    { ...change, content: { ...change.content, to: ["other@example.com"] } },
  ])
    expect(validateChoice(attempted, "123")).toBeUndefined();
  expect(validateChoice(change, "456")).toBeUndefined();
});
