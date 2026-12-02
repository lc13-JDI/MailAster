import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { startMailboxFixture, clientFixture } from './fixture-environment.mjs';

async function userReview(id, env) {
  const child = spawn(process.execPath, [clientFixture, 'user-review', id], { env, stdio: ['inherit', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', bytes => { output += bytes.toString(); });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, output }));
  });
}

async function run(approveOnly) {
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
    let cancelledId;
    if (!approveOnly) {
      cancelledId = await requestReview();
      console.log('第一次窗口请选择取消。');
      const cancelled = await userReview(cancelledId, fixture.env);
      assert(cancelled.code === 1 && /Cancelled\./.test(cancelled.output), '第一次未收到取消结果，请重新运行并选择取消');
      assert.equal((await fixture.control({})).deliveries.length, 0, '取消后服务器收到邮件');
    }
    console.log('现在请核对合成邮件，点击「确认这封邮件」，再完成 macOS 身份验证。');
    const next = await requestReview();
    if (cancelledId) assert.notEqual(next, cancelledId);
    const accepted = await userReview(next, fixture.env);
    assert.equal(accepted.code, 0, '本次确认未完成');
    assert.equal((await fixture.control({})).deliveries.length, 1, 'SMTP 次数不等于一');
    await client.close();
    client = await fixture.client();
    const inbox = await call('search_emails', { account: 'receiver', folder: 'INBOX', subject });
    const received = /\*\*(imap-[\w-]+)\*\*/.exec(inbox)?.[1];
    assert(received, '收件箱中未找到邮件');
    const read = await call('read_email', { account: 'receiver', message_id: received });
    assert(read.includes(body) && read.includes('合成附件.txt'), '收件端正文或附件不一致');
    const receipt = JSON.parse(await call('download_attachment', {
      account: 'receiver', message_id: received, attachment_id: '2', save_to: fixture.env.MAILASTER_DOWNLOAD_DIR,
    }));
    assert.deepEqual(readFileSync(receipt.path), bytes);
  } finally {
    try { await client?.close(); } finally { await fixture.close(); }
  }
  console.log(`PASS ${approveOnly ? '本人批准 1 次' : '本人取消 1 次、批准 1 次'}，SMTP 接受 1 封，收件端正文和附件匹配，临时数据已清理。`);
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--approve-only')) {
  console.error('Usage: node tests/integration/manual-approval.mjs [--approve-only]');
  process.exitCode = 2;
} else {
  run(args.length === 1).catch(error => { console.error(error.message); process.exitCode = 1; });
}
