import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
const { values } = parseArgs({ options: {
  offline: { type: 'boolean' }, 'from-baseline': { type: 'boolean' },
  codex: { type: 'string' }, previous: { type: 'string' }, sha256: { type: 'string' }, bound: { type: 'string' },
} });
const bound = values.bound;
if (bound) {
  process.on('uncaughtException', () => { console.error('FAIL bound metadata or registered Codex connection.'); process.exitCode = 1; });
  assert(!values.codex && !values.previous && !values.sha256 && !values['from-baseline'] && process.env.MAILASTER_CONFIG_DIR && process.env.MAILASTER_NODE);
}
const portable = values.codex !== undefined;
const fromBaseline = values['from-baseline'];
assert(portable ? !fromBaseline : !values.previous && !values.sha256, 'Use --codex <candidate.tgz> [--previous <previous.tgz>] [--sha256 <digest>].');
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readManifest = tgz => JSON.parse(execFileSync('tar', ['-xzOf', tgz, 'package/package.json'], { encoding: 'utf8' }));
if (values.sha256) assert.equal(createHash('sha256').update(readFileSync(values.codex)).digest('hex'), values.sha256, 'Unexpected candidate archive.');
const packageRoot = bound ? dirname(dirname(realpathSync(bound))) : root;
const pkg = portable ? readManifest(resolve(values.codex)) : JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
const bundle = portable ? resolve(values.codex) : join(root, 'artifacts', `${pkg.name}-${pkg.version}.tgz`);
const previousBundle = values.previous && resolve(values.previous);
assert.equal(pkg.name, 'mailaster');
if (!bound && !existsSync(bundle)) throw new Error('Run npm run pack:local first.');

// Use a directory outside the checkout. The installed program cannot resolve a
// missing runtime dependency via the checkout's ancestor node_modules.
const temporary = mkdtempSync(join(tmpdir(), 'mailaster-install-'));
const prefix = join(temporary, 'prefix');
const config = bound ? resolve(process.env.MAILASTER_CONFIG_DIR) : join(temporary, 'config');
const settings = join(config, 'accounts.json');
const bin = bound ? resolve(bound) : join(prefix, 'bin', 'mailaster');
const env = {
  PATH: process.env.PATH, MAILASTER_NODE: bound ? process.env.MAILASTER_NODE : process.execPath, MAILASTER_CONFIG_DIR: config, MAILASTER_LOG_DIR: join(temporary, 'logs'),
  MAILASTER_DOWNLOAD_DIR: join(temporary, 'downloads'),
};
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
function npm(command, ...options) {
  return execFileSync('npm', [command, ...options, '--userconfig', '/dev/null', '--ignore-scripts',
    '--no-audit', '--no-fund', '--cache', join(temporary, 'npm-cache'), ...(portable || values.offline ? ['--offline'] : [])],
  { cwd: temporary, encoding: 'utf8' });
}

const registration = 'mailaster-install-check';
const codexHome = join(temporary, 'codex');
const codexEnv = { PATH: process.env.PATH, CODEX_HOME: codexHome };
const codex = (...args) => execFileSync('codex', args, { cwd: temporary, env: codexEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const requiredTools = ['list_accounts', 'search_emails', 'read_email', 'mark_read', 'forward_email', 'create_draft', 'update_draft', 'send_draft', 'download_attachment'];

// Ask Codex itself to initialize the configured server and inventory its tools.
// Each invocation starts a new app-server and a new native stdio connection.
async function codexHandshake(version, required, hasAccount, expectedRows) {
  const child = spawn('codex', ['app-server'], { cwd: temporary, env: codexEnv, stdio: ['pipe', 'pipe', 'ignore'] });
  const done = new Promise(resolve => child.once('close', resolve));
  let failure;
  child.on('error', error => { failure = error; });
  child.stdin.on('error', error => { failure = error; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const send = request => child.stdin.write(JSON.stringify(request) + '\n');
  let thread, toolCount;
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'installation-check', version: '1' }, capabilities: null } });
    for await (const line of createInterface({ input: child.stdout })) {
      const reply = JSON.parse(line);
      if (reply.id === 1) {
        assert(reply.result && !reply.error, 'Codex initialization failed.');
        send({ method: 'initialized' });
        send({ id: 2, method: 'thread/start', params: { cwd: temporary, ephemeral: true, approvalPolicy: 'never' } });
      } else if (reply.id === 2) {
        assert(reply.result?.thread?.id && !reply.error, 'Temporary Codex session failed.');
        thread = reply.result.thread.id;
        send({ id: 3, method: 'mcpServerStatus/list', params: { threadId: thread } });
      } else if (reply.id === 3) {
        assert(reply.result && !reply.error, 'Codex MCP inventory failed.');
        const record = reply.result.data.find(entry => entry.name === registration);
        assert(record, 'Codex did not connect to the registered server.');
        assert.equal(record.serverInfo?.name, pkg.name, 'Registered server did not advertise its name; runtime=' + record.runtimeStatus + ', tools=' + Object.keys(record.tools).length);
        if (version) assert.equal(record.serverInfo.version, version);
        const names = Object.keys(record.tools);
        for (const name of required) assert(names.includes(name), name);
        toolCount = names.length;
        send({ id: 4, method: 'mcpServer/tool/call', params: { threadId: thread, server: registration, tool: 'list_accounts', arguments: {} } });
      } else if (reply.id === 4) {
        assert(reply.result && !reply.error && !reply.result.isError, 'Registered list_accounts failed.');
        const list = reply.result.content.map(item => item.text).join('\n');
        if (expectedRows) {
          const rows = list.split('\n').map(row => /^- \*\*[^*]+\*\* \([^)]+\)/.exec(row)?.[0]).sort();
          assert(JSON.stringify(rows) === JSON.stringify(expectedRows), 'Bound account listing changed.');
        } else assert(hasAccount ? list.includes('smoke-test') : /No accounts configured/i.test(list), 'Unexpected test account listing');
        return toolCount;
      }
    }
    throw failure ?? new Error('Codex exited before the registered handshake completed.');
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    await done;
    clearTimeout(timeout);
  }
}

async function inspect(version, hasAccount, legacy = false) {
  const required = legacy ? ['list_accounts', 'read_email'] : requiredTools;
  if (portable) {
    return codexHandshake(version, required, hasAccount);
  }
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'installation-check', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: bin, cwd: temporary, env, stderr: 'pipe' }));
    const handshake = client.getServerVersion();
    assert.equal(handshake.name, pkg.name);
    if (version) assert.equal(handshake.version, version);
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    for (const name of required) {
      assert(names.includes(name), name);
    }
    const result = await client.callTool({ name: 'list_accounts', arguments: {} });
    assert(!result.isError);
    const list = result.content.map(item => item.text).join('\n');
    assert(hasAccount ? list.includes('smoke-test') : /No accounts configured/i.test(list), 'Unexpected test account listing');
    return tools.length;
  } finally {
    await client.close();
  }
}

async function installBaseline() {
  const commit = '330cfdf38f3f072ead0b79976e67b7c5ccacd8d4';
  const source = join(temporary, 'baseline');
  mkdirSync(source);
  const snapshot = execFileSync('git', ['archive', commit, 'src', 'tsconfig.json', 'package.json', 'package-lock.json'], { cwd: root });
  execFileSync('tar', ['-xf', '-', '-C', source], { input: snapshot });
  const packages = readJson(join(root, 'package-lock.json')).packages;
  for (const [path, entry] of Object.entries(readJson(join(source, 'package-lock.json')).packages)) {
    if (!path) continue;
    assert.equal(packages[path]?.version, entry.version, path);
    assert.equal(packages[path]?.integrity, entry.integrity, path);
  }
  // This local source install uses the baseline's locked dependencies already
  // available in the checkout. The candidate itself is installed from its tgz.
  symlinkSync(join(root, 'node_modules'), join(source, 'node_modules'), 'dir');
  execFileSync(process.execPath, [join(source, 'node_modules/typescript/bin/tsc')], { cwd: source });
  npm('install', '--global', '--prefix', prefix, '--install-links=false', source);
  assert.equal(realpathSync(bin), realpathSync(join(source, 'dist/server.js')));
  await inspect(readJson(join(source, 'package.json')).version, false, true);
  const seed = `
    import { AccountManager } from './dist/accounts.js';
    import { queueSend } from './dist/pending.js';
    new AccountManager().addAccount('smoke-test', {
      provider: 'imap', email: 'smoke@example.com', host: '127.0.0.1', port: 993,
      smtpHost: '127.0.0.1', smtpPort: 465, approval: 'external',
      allowedRecipients: ['receiver@example.com'], dailySendLimit: 1,
    });
    const message = queueSend({ account: 'smoke-test', tool: 'send_email', reason: 'approval',
      action: { kind: 'send' }, to: ['receiver@example.com'], cc: [], bcc: [], subject: 'Upgrade fixture',
      body: 'Synthetic pending request', attachments: [] });
    console.log(message.id);
  `;
  const id = execFileSync(process.execPath, ['--input-type=module', '-e', seed], { cwd: source, env, encoding: 'utf8' }).trim();
  assert.match(id, /^[0-9a-f]{8}$/);
  await inspect(readJson(join(source, 'package.json')).version, true, true);
  return id;
}

function removeRegistration() {
  codex('mcp', 'remove', registration);
  assert(!JSON.parse(codex('mcp', 'list', '--json')).some(entry => entry.name === registration));
}

async function verify() {
  if (!bound) mkdirSync(config, { mode: 0o700 });
  if (portable || bound) {
    mkdirSync(codexHome, { mode: 0o700 });
    writeFileSync(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n', { mode: 0o600 });
    codex('mcp', 'add', registration, ...Object.entries(env).filter(([key]) => key !== 'PATH')
      .flatMap(([key, value]) => ['--env', key + '=' + value]), '--', bin);
    const entry = JSON.parse(codex('mcp', 'get', registration, '--json'));
    assert(entry.enabled && entry.transport.type === 'stdio' && entry.transport.command === bin, 'Unexpected Codex registration.');
    assert.equal(entry.transport.env.MAILASTER_CONFIG_DIR, config);
    assert.equal(entry.transport.env.MAILASTER_NODE, env.MAILASTER_NODE);
  }
  if (bound) {
    const expected = Object.entries(readJson(settings).accounts).map(([alias, account]) => {
      assert(account.provider === 'imap' && account.accountId && account.credentialRef && !account.unlinking && ['qq', 'fudan', 'fudan-mail', '163'].includes(account.preset));
      return `- **${alias}** (${account.preset})`;
    }).sort();
    assert(expected.length > 0);
    for (let connection = 0; connection < 2; connection++) await codexHandshake(pkg.version, ['list_accounts'], true, expected);
    removeRegistration();
    console.log(`PASS ${expected.length} bound aliases matched on two independent Codex connections; temporary registration removed.`);
    return;
  }
  const source = join(temporary, 'package');
  execFileSync('tar', ['-xzf', bundle, '-C', temporary]);
  const lock = readJson(join(source, 'npm-shrinkwrap.json'));
  assert.deepEqual(Object.keys(lock.packages), ['']);
  // Exercise an actual npm version transition. Only this disposable predecessor
  // has a synthetic version; the final installation uses the delivered tarball.
  const manifest = readJson(join(source, 'package.json'));
  if (!portable) {
    const lockHash = createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex');
    assert.equal(manifest.mailasterBuild.lockfileSHA256, lockHash, 'Repack after changing dependency versions.');
  }
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.equal(manifest.engines.node, process.versions.node);
  const install = join(prefix, 'lib', 'node_modules', pkg.name);
  let pendingId;
  if (fromBaseline) {
    pendingId = await installBaseline();
  } else {
    let previous = '0.0.0-install-fixture', archive = previousBundle;
    if (archive) {
      const predecessor = readManifest(archive);
      assert.equal(predecessor.name, pkg.name);
      assert.notEqual(predecessor.version, pkg.version, 'Supply a distinct predecessor.');
      previous = predecessor.version;
    } else {
      manifest.version = previous;
      writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
      const oldLock = { ...lock, version: previous, packages: { ...lock.packages, '': { ...lock.packages[''], version: previous } } };
      writeFileSync(join(source, 'npm-shrinkwrap.json'), JSON.stringify(oldLock));
      const [oldPack] = JSON.parse(npm('pack', source, '--json', '--pack-destination', temporary));
      archive = join(temporary, oldPack.filename);
    }
    npm('install', '--global', '--prefix', prefix, archive);
    assert.equal(readJson(join(install, 'package.json')).version, previous);
    await inspect(previousBundle ? previous : undefined, false, !!previousBundle);
    writeFileSync(settings, JSON.stringify({ accounts: { 'smoke-test': {
      provider: 'imap', email: 'smoke@example.com', host: '127.0.0.1', port: 993,
      smtpHost: '127.0.0.1', smtpPort: 465, readOnly: true,
    } } }), { mode: 0o600 });
  }
  const synthetic = readFileSync(settings, 'utf8');
  const pendingFile = pendingId && join(config, 'pending', pendingId + '.json');
  const originalPending = pendingFile && readFileSync(pendingFile);
  npm('install', '--global', '--prefix', prefix, bundle);
  assert.equal(readJson(join(install, 'package.json')).version, pkg.version);
  assert.equal(realpathSync(bin), realpathSync(join(install, pkg.bin.mailaster)));
  accessSync(bin, constants.X_OK);
  assert.deepEqual(readJson(join(install, 'npm-shrinkwrap.json')), lock);
  assert(!existsSync(join(install, 'node_modules')), 'Isolated release requested external runtime dependencies.');
  for (const name of ['mailaster-worker.cjs', 'mailaster-worker-notices.txt']) accessSync(join(install, 'dist', name));
  const toolCount = await inspect(pkg.version, true);
  await inspect(pkg.version, true);
  const cli = JSON.parse(execFileSync(bin, ['tool', 'list_accounts'], { cwd: temporary, env, input: '{}', encoding: 'utf8' }));
  assert(JSON.stringify(cli).includes('smoke-test'));
  assert.equal(readFileSync(settings, 'utf8'), synthetic);
  if (pendingId) {
    assert.equal(readJson(pendingFile).schemaVersion, undefined);
    const result = spawnSync(bin, ['approve', pendingId], { cwd: temporary, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2);
    assert.match(result.stdout, /Unknown command/);
    assert.deepEqual(readFileSync(pendingFile), originalPending);
  }
  npm('uninstall', '--global', '--prefix', prefix, pkg.name);
  assert(!existsSync(bin));
  assert(!existsSync(install));
  assert.equal(readFileSync(settings, 'utf8'), synthetic);
  if (pendingFile) assert.deepEqual(readFileSync(pendingFile), originalPending);
  if (portable) {
    npm('install', '--global', '--prefix', prefix, bundle);
    const { accounts } = readJson(settings);
    assert.deepEqual(Object.keys(accounts), ['smoke-test']);
    assert(!accounts['smoke-test'].credentialRef && !accounts['smoke-test'].retiredCredentialRefs?.length);
    execFileSync(bin, ['account', 'remove', 'smoke-test'], { cwd: temporary, env, stdio: 'pipe' });
    assert.deepEqual(readJson(settings).accounts, {});
    await inspect(pkg.version, false);
    removeRegistration();
    console.log('PASS temporary Codex registration and reconnect. After reinstall, account remove unbound the fixture; Codex listed zero accounts. Registration removed.');
  }
  console.log(`PASS ${process.platform}/${process.arch} ${pkg.name} ${pkg.version}, self-contained worker, ${toolCount} tools.`);
  console.log(fromBaseline
    ? 'PASS historical JS source install upgraded to native package, preserved account guards, refused legacy send request, uninstall retained original files.'
    : `PASS clean npm prefix, ${previousBundle ? 'previous local package' : 'synthetic predecessor'} upgrade, installed CLI, stdio reconnect, uninstall retained account metadata.`);
}
try { await verify(); } finally {
  rmSync(temporary, { recursive: true, force: true });
}
