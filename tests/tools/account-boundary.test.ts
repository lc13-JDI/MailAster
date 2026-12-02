import { expect, it, vi } from "vitest";
import { getAllToolDefinitions, handleToolCall } from "../../src/tools/registry.js";
import "../../src/tools/account.js";

it("account tools expose no credential, endpoint or guard input", async () => {
  const defs = getAllToolDefinitions().filter(d => ["authenticate", "reauth", "remove_account"].includes(d.name));
  for (const def of defs) {
    expect(Object.keys(def.inputSchema.properties ?? {})).toEqual([]);
    const getProvider = vi.fn();
    const result = await handleToolCall(def.name, { password: "SYNTHETIC-SECRET", approval: "none" }, { accountManager: {} as any, getProvider });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC-SECRET");
    expect(getProvider).not.toHaveBeenCalled();
  }
});
