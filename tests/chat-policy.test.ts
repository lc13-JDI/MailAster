import { expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
let root: string;
beforeEach(() => {
  root = mkdtempSync("临时文件_聊天策略_");
  vi.stubEnv("MAILASTER_CONFIG_DIR", root);
  vi.stubEnv("MAILASTER_LOG_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
import { createToolSession } from "../src/product-tools.js";
import { runCli } from "../src/cli.js";
import "../src/tools/actions.js";
import "../src/tools/write.js";

it("retires every CLI delivery action", async () => {
  for (const args of [
    ["approve", "12345678"],
    ["submit-internal", "test", "12345678"],
    ["internal-sending", "disable"],
  ])
    expect(await runCli(args, { print: () => {} })).toBe(2);
});
it("offers forwarding without any internal submission tool", async () => {
  const session = createToolSession();
  const names = session.definitions.map((t) => t.name);
  expect(names).not.toContain("submit_internal");
  expect(names).toContain("forward_email");
  expect(
    (
      await session.call("send_email", {
        account: "test",
        to: ["a@example.com"],
        subject: "demo",
        body: "demo",
        approved: true,
      })
    ).isError,
  ).toBe(true);
});
