// From a built checkout, run: node tests/integration/real-read-status.mjs [local.json]
// Input (stdin or file): {"binary":"/absolute/path/to/mailaster","cases":[
// {"account":"accept-qq","senderAccount":"accept-163","subject":"exact test subject",
//  "since":"2026-12-01T08:00:00+08:00","before":"2026-12-01T09:00:00+08:00"}]}
// Use the acceptance login's MAILASTER_CONFIG_DIR and its other printed environment settings.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { strictAddress } from '../../dist/providers/headers.js';
import { decodeImapId } from '../../dist/providers/imap-id.js';

function requireMatch(condition) {
  if (!condition) throw new Error('Acceptance condition failed');
}

// Remove mail-supplied prose before interpreting status lines, handles or cursors.
export function unpack(text) {
  const fields = [];
  const frame = text.replace(/\[UNTRUSTED_([A-Z_]+)_([a-f0-9]{8})\]\n([\s\S]*?)\n\[\/UNTRUSTED_\1_\2\]/g,
    (_whole, name, _nonce, value) => '<' + name + ':' + (fields.push(value) - 1) + '>');
  requireMatch(!frame.includes('[UNTRUSTED_'));
  return {
    frame,
    values(part, name) {
      const matches = [...part.matchAll(new RegExp('<' + name + ':(\\d+)>', 'g'))];
      return matches.map(match => fields[Number(match[1])]);
    },
    field(part, name) {
      const values = this.values(part, name);
      requireMatch(values.length === 1);
      return values[0];
    },
  };
}

function readStatus(part) {
  const values = [...part.matchAll(/^\*\*Read status:\*\* (read|unread|unknown)$/gm)];
  requireMatch(values.length === 1 && values[0][1] !== 'unknown');
  return values[0][1];
}

export async function withClient(connect, work, onToolError) {
  const client = await connect();
  try {
    return await work(async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError && onToolError) {
        onToolError(name, result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'));
      }
      requireMatch(!result.isError && result.content.length === 1 && result.content[0].type === 'text');
      return result.content[0].text;
    });
  } finally { await client.close(); }
}

export async function verifyReadStatus(connect, spec, accounts) {
  const receiver = accounts[spec.account];
  const sender = accounts[spec.senderAccount];
  const report = { provider: ['qq', 'fudan', '163'].includes(receiver?.preset) ? receiver.preset : 'unspecified',
    passed: false, restored: 'not-needed' };
  let stage = 'validate-input', initial, handle, verified = false;
  const search = () => withClient(connect, async call => {
    const hits = [], visited = new Set();
    let cursor;
    do {
      const result = unpack(await call('search_emails', {
        account: spec.account, folder: 'INBOX', sender: sender.email, subject: spec.subject,
        since: spec.since, before: spec.before, max_results: 100, ...(cursor ? { cursor } : {}),
      }));
      const rows = result.frame.split(/(?=^\*\*imap-[A-Za-z0-9_-]+\*\* \|)/m);
      for (const row of rows) {
        const id = /^\*\*(imap-[A-Za-z0-9_-]+)\*\* \|/.exec(row)?.[1];
        if (!id || result.field(row, 'SUBJECT') !== spec.subject) continue;
        requireMatch(strictAddress(result.field(row, 'FROM')) === strictAddress(sender.email));
        const received = Date.parse(result.field(row, 'RECEIVED_AT'));
        requireMatch(received >= Date.parse(spec.since) && received < Date.parse(spec.before));
        const scoped = decodeImapId(id, receiver.accountId ?? spec.account, false);
        requireMatch(scoped.folder.toUpperCase() === 'INBOX' && scoped.uidValidity);
        hits.push({ id, status: readStatus(row) });
      }
      const cursors = [...result.frame.matchAll(/^Next cursor: ([A-Za-z0-9_.-]+)$/gm)];
      requireMatch(cursors.length === 1 && !visited.has(cursors[0][1]));
      cursor = cursors[0][1];
      visited.add(cursor);
    } while (cursor !== 'none');
    requireMatch(hits.length === 1 && (!handle || handle === hits[0].id));
    return hits[0];
  });
  const read = () => withClient(connect, async call => {
    const view = unpack(await call('read_email', { account: spec.account, message_id: handle }));
    const value = name => view.field(view.frame, name);
    requireMatch(value('SUBJECT') === spec.subject && strictAddress(value('FROM_ADDRESSES')) === strictAddress(sender.email)
      && strictAddress(value('TO')) === strictAddress(receiver.email) && value('EMAIL_CONTENT').trim().length > 0);
    verified = true;
    return readStatus(view.frame);
  });
  const mark = target => withClient(connect, call => call('mark_read',
    { account: spec.account, message_id: handle, read: target === 'read' }));
  try {
    requireMatch(receiver?.provider === 'imap' && sender?.provider === 'imap' && strictAddress(receiver.email)
      && strictAddress(sender.email) && strictAddress(receiver.email) !== strictAddress(sender.email));
    requireMatch(typeof spec.subject === 'string' && spec.subject.trim() && !/[\r\n]/.test(spec.subject));
    requireMatch([spec.since, spec.before].every(v => typeof v === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(v))
      && Date.parse(spec.since) < Date.parse(spec.before));
    stage = 'locate-unique-test-message';
    ({ id: handle, status: initial } = await search());
    report.initial = initial;
    stage = 'verify-original-sender-and-recipient';
    requireMatch(await read() === initial);
    stage = 'mark-unread';
    await mark('unread');
    report.afterMarkUnread = (await search()).status;
    requireMatch(report.afterMarkUnread === 'unread');
    stage = 'ordinary-read';
    report.ordinaryRead = await read();
    requireMatch(report.ordinaryRead === 'unread');
    stage = 'reconnect-after-ordinary-read';
    report.afterOrdinaryRead = (await search()).status;
    requireMatch(report.afterOrdinaryRead === 'unread');
    stage = 'mark-read';
    await mark('read');
    report.afterMarkRead = (await search()).status;
    requireMatch(report.afterMarkRead === 'read');
    report.passed = true;
  } catch { report.failure = stage; }
  finally {
    if (handle && initial) {
      report.restored = 'unverified';
      try {
        // An interrupted STORE may have succeeded. Only restore after an independent
        // observation of the identical UID within the same mailbox generation.
        if ((await search()).status !== initial) {
          requireMatch(verified);
          try { await mark(initial); } catch { /* Confirm an uncertain restoration without retrying the write. */ }
        }
        requireMatch((await search()).status === initial);
        report.restored = initial;
      } catch {
        report.passed = false;
        report.failure ??= 'restore-original-status';
      }
    }
  }
  return report;
}

async function main() {
  requireMatch(process.argv.length <= 3);
  const input = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8'));
  requireMatch(isAbsolute(input.binary) && basename(input.binary) === 'mailaster' && Array.isArray(input.cases) && input.cases.length > 0);
  const env = Object.fromEntries(['MAILASTER_NODE','MAILASTER_CONFIG_DIR','MAILASTER_LOG_DIR','MAILASTER_DOWNLOAD_DIR']
    .filter(k => process.env[k]).map(k => [k, process.env[k]]));
  env.MAILASTER_NODE ??= process.execPath;
  const accounts = JSON.parse(readFileSync(join(env.MAILASTER_CONFIG_DIR ?? join(homedir(), '.mailaster'), 'accounts.json'), 'utf8')).accounts;
  const connect = async () => {
    const client = new Client({ name: 'local-read-status-acceptance', version: '1' });
    const transport = new StdioClientTransport({ command: input.binary, env, stderr: 'ignore' });
    try {
      await client.connect(transport);
      requireMatch(client.getServerVersion()?.name === 'mailaster');
      return client;
    }
    catch (error) { await transport.close(); throw error; }
  };
  for (const [index, spec] of input.cases.entries()) {
    const bound = spec && [spec.account, spec.senderAccount].every(alias => typeof alias === 'string'
      && Object.hasOwn(accounts, alias) && accounts[alias].accountId && accounts[alias].credentialRef
      && ['qq', 'fudan', '163'].includes(accounts[alias].preset));
    const report = bound ? await verifyReadStatus(connect, spec, accounts) : { passed: false, failure: 'unbound-account' };
    console.log(JSON.stringify({ case: index + 1, ...report }));
    if (!report.passed) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.log('{"passed":false,"failure":"input-or-installation"}'); process.exitCode = 1; });
}
