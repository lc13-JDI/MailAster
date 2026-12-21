import { configureInternalSending } from "../legacy-policy.js";
import { AccountManager } from "../../src/accounts.js";
import { expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImapFlow } from "imapflow";
import { ImapProvider } from "../../src/providers/imap.js";
import { startMailboxFixture, clientFixture } from './fixture-environment.mjs';
import { verifyQqArchive } from './real-qq-archive.mjs';

async function withArchiveAccounts(run: (fixture: Awaited<ReturnType<typeof startMailboxFixture>>, configDir:string) => Promise<void>) {
  const fixture = await startMailboxFixture();
  const configDir = fixture.env.MAILASTER_CONFIG_DIR;
  const accountsPath = join(configDir, 'accounts.json');
  const settings = JSON.parse(readFileSync(accountsPath, 'utf8'));
  const qq = 'mailaster-protocol-fixture@qq.com';
  for (const [alias, preset] of Object.entries({ sender:'qq', receiver:'fudan', copy:'163' })) {
    Object.assign(settings.accounts[alias], { accountId:randomUUID(), credentialRef:randomUUID(), preset, allowedRecipients:['@example.com', qq] });
  }
  settings.accounts.sender.email = qq;
  writeFileSync(accountsPath, JSON.stringify(settings));
  try {
    await fixture.control({seed:'qq-archive-account'});
    configureInternalSending(new AccountManager(configDir),["sender","receiver","copy"]);
    await run(fixture,configDir);
  } finally { await fixture.close(); }
}

it('resumes each frozen request, keeps a missing QQ marker pending, and checks the independent Fudan return route', async () => withArchiveAccounts(async (fixture,configDir) => {
  const client = await fixture.archiveClient();
  const counts = { queued:0, submitted:0, repaired:0 };
  let loseQueueAcknowledgement = true;
  async function call(name:string,args:Record<string,unknown>) {
    const result = await client.callTool({ name, arguments:args });
    const text = (result.content as {text:string}[])[0].text;
    if (result.isError) throw Error(text);
    if (name === 'send_email') {
      counts.queued++;
      if (loseQueueAcknowledgement) {
        loseQueueAcknowledgement = false;
        throw Error('simulation: lost queue acknowledgement');
      }
    }
    if (name === 'fixture_review') counts.submitted++;
    return text;
  }
  function verifyArchive(id:string) {
    counts.repaired++;
    const result = spawnSync(process.execPath, [clientFixture,'repair',id,'verify-archive'], { env:fixture.env });
    expect([0,1]).toContain(result.status);
  }
  const check = (route:string,run:boolean) => verifyQqArchive({configDir,route,run,waitMs:0,call,verifyArchive});
  try {
    await fixture.control({faults:['auto-file-sent','rewrite-sent-id','drop-delivery-marker']});
    await expect(check('qq',false)).rejects.toThrow('no-existing-request');
    await expect(check('qq',true)).rejects.toThrow('lost queue acknowledgement');
    const frozen = await check('qq',false);
    expect(frozen).toMatchObject({smtp:'pending',passed:false,filingPassed:false});
    const missing = await check('qq',true);
    expect(missing).toMatchObject({request:frozen.request,route:'qq-fudan',smtp:'accepted',archive:'pending',
      received:{count:1,verified:true},sentCopy:{count:1,verified:true},storedIdsMatch:true,sentIdMatchesSmtp:false,
      markerIssued:true,frozenMarkerRead:true,archiveVerificationAttempted:true,filingPassed:false,passed:false});
    expect((await check('qq',true)).request).toBe(frozen.request);
    expect(counts).toMatchObject({queued:1,submitted:1});
    await fixture.control({faults:['auto-file-sent']});
    const reverse = await check('fudan',true);
    expect(reverse).toMatchObject({route:'fudan-qq',smtp:'accepted',archiveBeforeCheck:'done',archive:'done',
      received:{count:1,verified:true},sentCopy:{count:1,verified:true},storedIdsMatch:true,sentIdMatchesSmtp:true,
      markerIssued:false,archiveVerificationAttempted:false,filingPassed:true,passed:true});
    expect(reverse.request).not.toBe(frozen.request);
    expect(await check('fudan',false)).toEqual(reverse);
    expect(counts).toEqual({queued:2,submitted:2,repaired:2});
    expect((await fixture.control({})).deliveries).toHaveLength(2);
  } finally { await client.close(); }
}),60_000);


it.each([false,true])('checks a rewritten QQ Sent ID with the retained marker and no resubmission (lost reply %s)', async lostReply => {
  await withArchiveAccounts(async (fixture,configDir) => {
    await fixture.control({faults:['auto-file-sent','rewrite-sent-id',...(lostReply ? ['lost-reply'] : [])]});
    const client = await fixture.archiveClient();
    const writes:string[] = [];
    let inboxUnavailable = false;
    const check = (run:boolean) => verifyQqArchive({configDir,run,waitMs:0,
      call:async (name:string,args:Record<string,unknown>) => {
        if (name === 'send_email' || name === 'fixture_review') writes.push(name);
        if (inboxUnavailable && name === 'read_email' && args.account === 'receiver') throw Error('inbox unavailable');
        const result = await client.callTool({name,arguments:args});
        const text = (result.content as {text:string}[])[0].text;
        if (result.isError) throw Error(text);
        return text;
      }, verifyArchive:async () => { throw Error('unexpected repair'); } });
    try {
      const first = await check(true);
      expect(first).toMatchObject({smtp:lostReply ? 'unknown' : 'accepted',archive:lostReply ? 'not-applicable' : 'done',
        archiveVerificationAttempted:false,received:{count:1,verified:true},sentCopy:{count:1,verified:true},
        storedIdsMatch:true,sentIdMatchesSmtp:false,filingPassed:!lostReply,passed:!lostReply});
      expect(await check(true)).toEqual(first);
      expect(await check(false)).toEqual(first);
      if (!lostReply) {
        inboxUnavailable = true;
        expect(await check(false)).toMatchObject({archive:'done',received:{error:'lookup-unavailable'},filingPassed:false,passed:false});
      }
      expect(writes).toEqual(['send_email','fixture_review']);
      expect((await fixture.control({})).deliveries).toHaveLength(1);
    } finally { await client.close(); }
  });
},30_000);

it('checks filing independently when the stored body differs only by final line breaks', async () => {
  await withArchiveAccounts(async (fixture,configDir) => {
    await fixture.control({faults:['auto-file-sent','rewrite-sent-id','drop-delivery-marker']});
    const client = await fixture.archiveClient();
    let repairs = 0;
    let addInternalChange = false;
    async function call(name:string,args:Record<string,unknown>) {
      const result = await client.callTool({name,arguments:args});
      const text = (result.content as {text:string}[])[0].text;
      if (result.isError) throw Error(text);
      if (name !== 'read_email') return text;
      // Model a provider-specific rendering change to a known fixture reply.
      return text.replace(/\r\n\n(?=\[\/UNTRUSTED_EMAIL_CONTENT_)/,
        (addInternalChange ? 'changed' : '') + (args.account === 'sender' ? '\r\n\r\n\n' : '\n'));
    }
    const check = (run:boolean) => verifyQqArchive({configDir,call,run,waitMs:0,
      verifyArchive:async (id:string) => {
        repairs++;
        const result = spawnSync(process.execPath,[clientFixture,'repair',id,'verify-archive'],{env:fixture.env});
        expect(result.status).toBe(1);
      }});
    try {
      const drift = await check(true);
      expect(drift).toMatchObject({smtp:'accepted',archive:'pending',passed:false,archiveVerificationAttempted:true,
        received:{identified:true,verified:false,exactBody:false,bodyEnding:{crlf:0,lf:0}},
        sentCopy:{identified:true,verified:false,exactBody:false,bodyEnding:{crlf:2,lf:0}},
        expectedBodyEnding:{crlf:1,lf:0},storedIdsMatch:true,sentIdMatchesSmtp:false});
      addInternalChange = true;
      const changed = await check(false);
      expect(changed).toMatchObject({received:{identified:false,verified:false},sentCopy:{identified:false,verified:false},
        archive:'pending',archiveVerificationAttempted:false,passed:false});
      expect(repairs).toBe(1);
      expect((await fixture.control({})).deliveries).toHaveLength(1);
    } finally { await client.close(); }
  });
},30_000);


it.each(['available','throws','unexpected-values'])('uses the private Sent handle before filing verification when inspection is %s', async inspection => {
  await withArchiveAccounts(async (fixture,configDir) => {
    const client = await fixture.archiveClient();
    const {imap:port} = JSON.parse(readFileSync(join(configDir,'fixture-ports.json'),'utf8'));
    const {accounts} = JSON.parse(readFileSync(join(configDir,'accounts.json'),'utf8'));
    const sender = accounts.sender;
    const imap = new ImapFlow({host:'127.0.0.1',port,secure:true,logger:false,tls:{ca:readFileSync(fixture.env.NODE_EXTRA_CA_CERTS)},
      auth:{user:sender.email,pass:'synthetic-fixture-only'}});
    const sent = new ImapProvider(imap,{} as any,sender.email,sender.accountId);
    const events:string[] = [], handles:string[] = [];
    let sentHandle = '', messageId = '';
    const receipt = (id:string) => join(configDir,'submissions',id);
    try {
      await imap.connect();
      const report = await verifyQqArchive({configDir,run:true,waitMs:0,
        call:async (name:string,args:Record<string,unknown>) => {
          const result = await client.callTool({name,arguments:args});
          const text = (result.content as {text:string}[])[0].text;
          if (result.isError) throw Error(text);
          if (name === 'fixture_review') {
            const dir = receipt(String(args.pending_id));
            const state = JSON.parse(readFileSync(join(dir,'status.json'),'utf8'));
            expect(state.archive).toBe('pending');
            messageId = state.messageId;
            // File the delayed synthetic server copy after the initial probe.
            // Its sole body difference from the accepted wire is a final CRLF.
            const wire = readFileSync(join(dir,'wire.eml'));
            await imap.append('Sent',Buffer.concat([wire,Buffer.from('\r\n')]),[],new Date());
          }
          if (name === 'read_email') {
            handles.push(String(args.message_id));
            if (args.account === 'sender') sentHandle = String(args.message_id);
          }
          return text;
        },
        inspectArchive:async (id:string,handle:string) => {
          events.push('inspect');
          expect(handle).toBe(sentHandle);
          const dir = receipt(id);
          const raw = readFileSync(join(dir,'wire.eml'));
          const state = JSON.parse(readFileSync(join(dir,'status.json'),'utf8'));
          const diagnostic = await sent.inspectArchive({messageId,archiveId:state.archiveId,raw},handle);
          expect(diagnostic.candidate).toMatchObject({result:'observed',flags:'active',raw:{complete:true,marker:'same'}});
          if (inspection === 'throws') throw Error('private diagnostic ' + handle + ' ' + messageId);
          if (inspection === 'unexpected-values') return {scan:{result:messageId},marker:'frozen',
            candidate:{result:'observed',flags:'active',raw:{complete:true,marker:handle}}};
          return {marker:'frozen',...diagnostic,privateDetail:messageId};
        },
        verifyArchive:async (...args:string[]) => {
          events.push('verify');
          expect(args).toHaveLength(1);
          const [id] = args;
          const result = spawnSync(process.execPath,[clientFixture,'repair',id,'verify-archive'],{env:fixture.env});
          expect(result.status).toBe(0);
          expect(existsSync(join(receipt(id),'wire.eml'))).toBe(false);
        },
      });
      const exposed = JSON.stringify(report);
      for (const value of [...handles,messageId]) expect(exposed).not.toContain(value);
      expect(events).toEqual(['inspect','verify']);
      expect(handles).toHaveLength(2);
      expect(report).toMatchObject({smtp:'accepted',archiveBeforeCheck:'pending',archive:'done',
        filingPassed:true,passed:false,storedIdsMatch:true,expectedBodyEnding:{crlf:1,lf:0},
        received:{identified:true,exactBody:true},sentCopy:{identified:true,exactBody:false,bodyEnding:{crlf:2,lf:0}},
        scanResult:inspection === 'available' ? 'matched' : 'unavailable',
        serverMarker:inspection === 'available' ? 'same' : 'not-directly-observed'});
      expect((await fixture.control({})).deliveries).toHaveLength(1);
    } finally { imap.close(); await client.close(); }
  });
},30_000);
