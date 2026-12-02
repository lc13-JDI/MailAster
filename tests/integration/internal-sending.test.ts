import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startMailboxFixture } from "./fixture-environment.mjs";

it("submits a prepared internal request once, holds external Bcc and never retries unknown DATA", async () => {
  const fixture = await startMailboxFixture();
  const client = await fixture.client();
  try {
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain("submit_internal");
    const file = join(fixture.env.MAILASTER_CONFIG_DIR, "accounts.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    for (const [alias, preset] of Object.entries({ sender: "qq", receiver: "163", copy: "fudan" })) {
      Object.assign(settings.accounts[alias], { accountId: randomUUID(), credentialRef: randomUUID(), preset });
    }
    writeFileSync(file, JSON.stringify(settings));
    const configure = (...args: string[]) => execFileSync(process.execPath, ["dist/server.js", "internal-sending", ...args], { env: fixture.env });
    const submit = (pending_id: string, account = "sender") => client.callTool({ name: "submit_internal", arguments: { account, pending_id } });
    async function prepare(subject: string, bcc: string[] = []) {
      const result = await client.callTool({ name: "send_email", arguments: { account: "sender", subject, body: "Loopback only",
        to: ["receiver@example.com"], bcc, confirm_new_recipient: true } });
      expect(result.isError).not.toBe(true);
      const text = (result.content as {text: string}[])[0].text;
      const match = /Pending id: ([a-f0-9]{8})/.exec(text);
      expect(match, text).toBeTruthy();
      return { id: match![1], text };
    }
    const deliveries = async () => (await fixture.control({})).deliveries.length;
    const before = await prepare("Unconfigured");
    expect((await submit(before.id)).isError).toBe(true);
    expect(await deliveries()).toBe(0);
    configure("enable", "sender", "receiver", "copy");
    const mix = await prepare("Mixed Bcc", ["outside@example.com"]);
    expect(mix.text).not.toContain("Prepared for authorized internal delivery");
    expect((await submit(mix.id)).isError).toBe(true);
    const one = await prepare("One internal message", ["copy@example.com"]);
    expect(one.text).toContain("submit_internal");
    expect((await submit(one.id, "copy")).isError).toBe(true);
    expect(await deliveries()).toBe(0);
    expect((await submit(one.id)).isError).not.toBe(true);
    expect((await submit(one.id)).isError).not.toBe(true);
    expect(await deliveries()).toBe(1);
    const received = (await fixture.control({})).received;
    expect(received.at(-1).subject).toBe("One internal message");
    expect(received.at(-1).bcc).toEqual([]);
    await fixture.control({ faults: ["lost-reply"] });
    const uncertain = await prepare("Final response lost");
    expect(JSON.stringify((await submit(uncertain.id)).content)).toContain("unknown");
    await fixture.control({ faults: [] });
    expect(JSON.stringify((await submit(uncertain.id)).content)).toContain("unknown");
    expect(await deliveries()).toBe(2);
    const revoked = await prepare("Revoked before submission");
    configure("disable");
    expect((await submit(revoked.id)).isError).toBe(true);
    expect(await deliveries()).toBe(2);
  } finally {
    await client.close();
    await fixture.close();
  }
}, 30_000);
