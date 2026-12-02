// Invoked only by the isolated protocol tests. The package ships dist/ only.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../dist/cli.js';
import { AccountManager } from '../../dist/accounts.js';
import { probe } from '../../dist/auth/imap-connection.js';
import { createImapProvider } from '../../dist/provider-factory.js';

const base = process.env.MAILASTER_CONFIG_DIR;
if (!base) throw new Error('Missing isolated account directory');
const ports = JSON.parse(readFileSync(join(base, 'fixture-ports.json'), 'utf8'));

function assertFixture(alias, config) {
  const syntheticQq = alias === 'sender' && config.preset === 'qq' && config.email === 'mailaster-protocol-fixture@qq.com';
  if (!['sender', 'receiver', 'copy'].includes(alias) || (!syntheticQq && config.email !== alias + '@example.com') ||
      config.host !== '127.0.0.1' || config.smtpHost !== config.host ||
      config.port !== ports.imap || config.smtpPort !== ports.smtp) {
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
} else if (mode === 'user-review') {
  // This path uses the packaged macOS review window and LocalAuthentication.
  process.exit(await runCli(['approve', ...args], { getProvider: connect }));
} else if (mode === 'approve' || mode === 'cancel' || mode === 'repair' || mode === 'status') {
  const command = mode === 'cancel' ? 'approve' : mode;
  const code = await runCli([command, ...args], {
    getProvider: connect,
    confirmPresence: async review => {
      // Print the review supplied to the OS helper for assertions in the parent.
      console.log(review);
      return mode === 'approve';
    },
  });
  process.exit(code);
} else {
  throw new Error('Unexpected fixture client mode');
}
