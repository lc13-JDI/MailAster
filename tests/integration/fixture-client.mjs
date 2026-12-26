// Invoked only by the isolated protocol tests. The package ships dist/ only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPendingWithDigest } from "../../dist/pending.js";
import { deliverReviewed, formatPending, runCli } from '../../dist/cli.js';
import { AccountManager } from '../../dist/accounts.js';
import { probe } from '../../dist/auth/imap-connection.js';
import { createImapProvider } from '../../dist/provider-factory.js';

const base = process.env.MAILASTER_CONFIG_DIR;
if (!base) throw new Error('Missing isolated account directory');
const ports = JSON.parse(readFileSync(join(base, 'fixture-ports.json'), 'utf8'));

function assertFixture(alias, config) {
  const syntheticQq = alias === 'sender' && config.preset === 'qq' && config.email === 'mailaster-protocol-fixture@qq.com';
  const endpointsMatch = config.preset === 'fudan-mail'
    ? config.smtpHost === undefined && config.smtpPort === undefined
    : config.smtpHost === config.host && config.smtpPort === ports.smtp;
  if (!['sender', 'receiver', 'copy'].includes(alias) || (!syntheticQq && config.email !== alias + '@example.com') ||
      config.host !== '127.0.0.1' || config.port !== ports.imap || !endpointsMatch) {
    throw new Error('The protocol fixture accepts only its synthetic loopback accounts');
  }
}

async function connect(alias, config, _dir, hooks) {
  assertFixture(alias, config);
  return createImapProvider(alias, config, { username: config.email, password: 'synthetic-fixture-only' }, hooks);
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'stdio') {
  const { serve } = await import('../../dist/server.js');
  await serve(connect);
} else if (mode === 'probe' || mode === 'probe-wrong-password') {
  const config = new AccountManager(base).getAccount('sender');
  assertFixture('sender', config);
  const result = await probe(config, {
    username: config.email, password: mode === 'probe' ? 'synthetic-fixture-only' : 'invalid-fixture-secret',
  });
  console.log(JSON.stringify(result));
 } else if (mode === 'repair' || mode === 'status') {
  process.exit(await runCli([mode,...args],{getProvider:connect}));
} else if (mode === 'approve' || mode === 'cancel') {
  // Test adapter accepts only synthetic accounts on the fixture's loopback ports.
  const frozen=readPendingWithDigest(args[0]);
  if (!frozen) process.exit(1);
  try {
    const code=await deliverReviewed(frozen.spec,frozen.digest,{ getProvider:connect,print:console.log },
      async snapshot=>{console.log(formatPending(snapshot));return mode==='approve'?snapshot.body:undefined},()=>true);
    process.exit(code);
  } catch(e) { console.log(e.message);process.exit(1); }
} else throw Error("Unexpected fixture client mode");
