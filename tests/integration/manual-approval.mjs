import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { startMailboxFixture } from './fixture-environment.mjs';

// An ordinary stdio client must retain the draft without offering a delivery path.
async function run() {
  const fixture = await startMailboxFixture();
  let client;
  try {
    client = await fixture.client();
    async function call(name, args) {
      const response = await client.callTool({ name, arguments: args });
      const text = response.content.map(item => item.text).join('\n');
      assert(!response.isError, text);
      return text;
    }
    const attach = join(fixture.directory, '合成附件.txt');
    const bytes = Buffer.from('MailAster local approval test');
    writeFileSync(attach, bytes);
    const subject = 'MailAster synthetic approval';
    const body = '只投递到本机隔离收件箱。';
    const created = await call('create_draft', {
      account: 'sender', to: ['receiver@example.com'], subject, body, attachments: [attach],
    });
    const draft = /Draft ID:\s*(\S+)/i.exec(created)?.[1];
    assert(draft, '无法识别新草稿');
    async function requestReview() {
      const queued = await call('send_draft', { account: 'sender', draft_id: draft, confirm_new_recipient: true });
      const id = /Pending id:\s*([\w-]+)/i.exec(queued)?.[1];
      assert(id, '无法识别待确认请求');
      return id;
    }
    const id = await requestReview();
    const names = (await client.listTools({})).tools.map(t => t.name);
    assert(!names.includes("review_interaction") && !names.includes("submit_internal"));
    const refused = await client.callTool({name:"review_interaction", arguments:{token:id,action:"dispatch",bodies:[body]}});
    assert(refused.isError);
    assert.equal((await fixture.control({})).deliveries.length, 0);
    assert((await call("list_drafts",{account:"sender"})).includes(draft));
    const read = await call("read_email",{account:"sender",message_id:draft});
    assert(read.includes(body) && read.includes('合成附件.txt'));
  } finally {
    try { await client?.close(); } finally { await fixture.close(); }
  }
  console.log("PASS ordinary stdio client retained the synthetic draft, zero SMTP deliveries.");
}

if(process.argv.length !== 2) throw Error("Usage: node tests/integration/manual-approval.mjs");
await run();
