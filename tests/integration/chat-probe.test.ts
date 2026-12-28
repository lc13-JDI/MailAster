import { expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { cardHtml } from "../../src/card.js";

test("desktop probe declares an inline resource and no delivery tool", () => {
  const request = (id: number, method: string, params = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const proc = spawnSync(process.execPath, ["scripts/chat-probe.mjs"], {
    input:
      [
        request(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {} }),
        request(2, "tools/list"),
        request(3, "resources/list"),
      ].join("\n") + "\n",
    encoding: "utf8",
  });
  expect(proc.status).toBe(0);
  const [, tools, resources] = proc.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).result);
  expect(tools.tools.map((t: { name: string }) => t.name)).toEqual(["preview_card", "preview_form", "probe_result"]);
  expect(tools.tools[0]._meta.ui.resourceUri).toEqual(resources.resources[0].uri);
  expect(tools.tools[0].description).toContain("once per turn");
});

test("synthetic forms require a fresh explicit decision and never preselect delivery", () => {
  const input =
    ["form", "openai/form"]
      .map((mode, id) =>
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "preview_form", arguments: { extended: mode === "openai/form" } },
        }),
      )
      .join("\n") + "\n";
  const proc = spawnSync(process.execPath, ["scripts/chat-probe.mjs"], { input, encoding: "utf8" });
  const forms = proc.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).params);
  expect(forms.map((f) => f.mode)).toEqual(["form", "openai/form"]);
  for (const form of forms) {
    expect(form.message).toContain("原文结束");
    expect(form.message).toContain("student36@example.com");
    expect(form.requestedSchema.required).toContain("decision");
    expect(form.requestedSchema.properties.decision.default).toBeUndefined();
    expect(form.requestedSchema.properties.decision.oneOf[0].const).toBe("cancel");
    expect(form.requestedSchema.properties.body.default).toContain("\n\n");
  }
  expect(forms[0].requestedSchema.properties.decision.oneOf[1].const).not.toBe(
    forms[1].requestedSchema.properties.decision.oneOf[1].const,
  );
});

test("the synthetic card uses the real renderer and component-only content without a mail action", () => {
  const input =
    [
      { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } },
      { method: "resources/read", params: { uri: "ui://mailaster/probe-v4.html" } },
      { method: "tools/call", params: { name: "preview_card", arguments: {} } },
    ]
      .map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }))
      .join("\n") + "\n";
  const proc = spawnSync(process.execPath, ["scripts/chat-probe.mjs"], { input, encoding: "utf8" });
  const [, resource, result] = proc.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).result);
  const html = resource.contents[0].text;
  expect(html).not.toMatch(/review_interaction|delivery_status|stop_delivery/);
  expect(html).toContain("probe_result");
  expect(html.split("function render(")[1]?.split("function decide(")[0]).toBe(
    cardHtml.split("function render(")[1].split("function decide(")[0],
  );
  const review = result._meta.review;
  expect(review.pages).toHaveLength(36);
  expect(review.quote).toContain("原文结束");
  expect(review.pages[0].body).toEqual("同学们好！\n\n请在周五前提交。\n谢谢大家！");
  expect(review.account).toContain("模拟");
  expect(JSON.stringify(result.content)).not.toContain(review.token);
  expect(result.structuredContent).toEqual({ mode: "simulation", count: 36, version: 4 });
});

test("the simulated decision is visible to hosts that only expose structured tool results", () => {
  const input = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "probe_result", arguments: { token: "expired", action: "cancel", bodies: [] } },
  });
  const proc = spawnSync(process.execPath, ["scripts/chat-probe.mjs"], { input: input + "\n", encoding: "utf8" });
  const result = JSON.parse(proc.stdout).result;
  expect(result.structuredContent?.receipt).toBe("已失效");
  expect(result.structuredContent?.receipt).toEqual(result.content[0].text);
  expect(cardHtml).toContain("structuredContent?.receipt");
});
