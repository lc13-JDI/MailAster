import { it, expect } from "vitest";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startMailboxFixture } from "./fixture-environment.mjs";
import { verifyDraftReplacement } from "../../scripts/verify-draft-replacement.mjs";

it("changes an empty-envelope initial draft to one bound peer and never repeats an ambiguous edit", async () => {
  const fixture = await startMailboxFixture();
  try {
    const configPath = join(fixture.env.MAILASTER_CONFIG_DIR, "accounts.json");
    const settings = JSON.parse(readFileSync(configPath, "utf8"));
    for (const [alias, preset] of [["sender","qq"],["receiver","fudan"],["copy","qq"]]) {
      Object.assign(settings.accounts[alias], { preset, accountId:randomUUID(), credentialRef:randomUUID() });
    }
    writeFileSync(configPath, JSON.stringify(settings));
    const attempts: string[] = [];
    let loseReply = false;
    let initialTo: string | undefined;
    let finalTo: string | undefined;
    const peer = (alias: string) => alias === "sender" ? "receiver@example.com" : "sender@example.com";
    async function call(name: string, args: Record<string, unknown>, downloadDir: string) {
      fixture.env.MAILASTER_DOWNLOAD_DIR = downloadDir;
      const session = await fixture.client();
      try {
        if (name === "create_draft" || name === "update_draft") {
          attempts.push(name);
          expect(args.to).toEqual(name === "create_draft" ? [] : [peer(String(args.account))]);
          expect([args.cc,args.bcc]).toEqual([[],[]]);
        }
        const result = await session.callTool({ name,arguments:args });
        if (loseReply && name === "update_draft" && !result.isError) {
          loseReply = false;
          throw new Error("native-call-interrupted");
        }
        let text = (result.content as {text:string}[])[0].text;
        if (name === "read_email" && !result.isError) {
          const alias = String(args.account);
          // Validate the actual stored To first, then model the provider's display projection.
          const to = /(\*\*To:\*\* \[UNTRUSTED_TO_([0-9a-f]{8})\]\n)([\s\S]*?)(\n\[\/UNTRUSTED_TO_\2\])/.exec(text);
          expect(to).toBeTruthy();
          const initial = text.includes("第 1 版");
          expect(to![3]).toBe(initial ? "" : peer(alias));
          const rendered = initial ? initialTo ?? (alias === "sender" ? "sender <sender@example.com>" : "")
            : finalTo ?? ("Test Peer <" + peer(alias) + ">");
          text = text.replace(to![0],to![1] + rendered + to![4]);
        }
        return {ok:!result.isError,text};
      } finally { await session.close(); }
    }
    const run = (alias: string, verifyOnly = false) => verifyDraftReplacement({
      call, alias, verifyOnly, peerEmail:peer(alias), config:settings.accounts[alias], preset:settings.accounts[alias].preset,
      stateDir:join(fixture.directory, alias),
    });
    const passed = {passed:true,oldUnreadable:true,finalUnique:true,initialAttachmentVerified:true,finalAttachmentVerified:true,matchingDrafts:1};
    expect(await run("sender",true)).toMatchObject({passed:false,error:"no-existing-draft-case"});
    expect(attempts).toEqual([]);
    for (const bad of ["receiver@example.com", "Other Name <sender@example.com>", "sender <sender@example.com>, other@example.com"]) {
      initialTo = bad;
      expect(await run("sender")).toMatchObject({passed:false,error:"unexpected-initial-recipient"});
      expect(attempts).toEqual(["create_draft"]);
    }
    initialTo = undefined;
    expect(await run("sender",true)).toMatchObject({passed:false,error:"no-existing-final-draft"});
    expect(attempts).toEqual(["create_draft"]);
    expect(await run("sender")).toMatchObject({...passed,initialTo:"self-projection",finalTo:"peer"});
    expect(await run("sender",true)).toMatchObject({...passed,initialTo:"self-projection",finalTo:"peer"});
    for (const bad of ["sender@example.com", "receiver@example.com, other@example.com",
      "receiver@example.com <other@example.com>", "other@example.com <receiver@example.com>"]) {
      finalTo = bad;
      expect(await run("sender")).toMatchObject({passed:false,error:"unexpected-final-recipient"});
      expect(attempts).toEqual(["create_draft","update_draft"]);
    }
    finalTo = undefined;
    expect(attempts).toEqual(["create_draft","update_draft"]);

    loseReply = true;
    expect(await run("receiver")).toMatchObject({passed:false,stage:"inspect-after-edit",initialCopies:0,finalCopies:1});
    expect(await run("receiver")).toMatchObject({...passed,initialTo:"empty",finalTo:"peer"});
    expect(attempts).toEqual(["create_draft","update_draft","create_draft","update_draft"]);

    await fixture.control({faults:["inject-draft-sibling"]});
    const split = await run("copy");
    expect(split).toMatchObject({passed:false,stage:"inspect-after-edit"});
    expect(split.matchingDrafts).toBeGreaterThan(1);
    await fixture.control({faults:[]});
    const repeated = await run("copy");
    expect(repeated).toMatchObject({passed:false,error:"multiple-versions-preserved",matchingDrafts:split.matchingDrafts});
    expect(attempts).toEqual(["create_draft","update_draft","create_draft","update_draft","create_draft","update_draft"]);
    for (const [alias,preset] of [["sender","qq"],["receiver","fudan"],["copy","qq"]]) {
      expect(readdirSync(join(fixture.directory,alias,preset)).some(f=>f.startsWith("临时文件_"))).toBe(false);
    }
    expect((await fixture.control({})).deliveries).toHaveLength(0);
    const pending = join(fixture.env.MAILASTER_CONFIG_DIR,"pending");
    expect(existsSync(pending) ? readdirSync(pending) : []).toEqual([]);
  } finally { await fixture.close(); }
}, 90_000);
