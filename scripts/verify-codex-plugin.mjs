// Desktop app-server end-to-end check. The one installer attempt and its progress survive failures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, appendFileSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { localCatalog, withCodex } from './manage-codex-plugin.mjs';

const { values } = parseArgs({ options: { codex: { type: 'string' }, install: { type: 'string' }, resume: { type: 'string' } } });
assert(Boolean(values.install) !== Boolean(values.resume), '使用 --install <解压包内的 install.command>，中断后改用 --resume <已保留的沙箱>。');
assert(process.env.TMPDIR, '先设置 TMPDIR 为本次测试的私有临时父目录。');
const parent = realpathSync(process.env.TMPDIR);
const temp = values.resume ? realpathSync(values.resume) : mkdtempSync(join(parent, 'mailaster-codex-plugin-'));
assert.equal(dirname(temp), parent);
assert(basename(temp).startsWith('mailaster-codex-plugin-') && lstatSync(temp).uid === process.getuid() && !(lstatSync(temp).mode & 0o077));
const journal = join(temp, 'progress.json');
const home = join(temp, '用户目录 with spaces');
const cwd = join(temp, 'new chat');
const codexHome = join(home, '.codex');
const support = join(home, 'Library/Application Support/MailAster');
const market = join(support, 'codex-marketplace');
const bin = join(support, 'bin/mailaster');
const helper = join(support, 'helpers/manage-codex-plugin.mjs');
const uninstaller = join(support, '卸载 MailAster.command');
const accountDir = join(home, '.mailaster');
const accountFile = join(accountDir, 'accounts.json');
const settings = '{"accounts":{}}\n';
const download = join(temp, 'download copy');
const relocated = download + ' moved';

const state = values.resume ? JSON.parse(readFileSync(journal, 'utf8')) :
  { schema: 1, codex: resolve(values.codex || '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'), marker: randomUUID(), chats: [] };
assert.equal(state.schema, 1);
assert(Array.isArray(state.chats) && typeof state.marker === 'string');
const codex = state.codex;
const childTemp = join(temp, 'tmp');
const env = { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: childTemp,
  CODEX_HOME: codexHome, MAILASTER_CONFIG_DIR: accountDir, MAILASTER_LOG_DIR: accountDir, MAILASTER_DOWNLOAD_DIR: join(home, 'Downloads/mailaster'),
  MAILASTER_CODEX: codex, MAILASTER_NODE: process.execPath,
  XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'),
  XDG_STATE_HOME: join(home, '.local/state'), XDG_RUNTIME_DIR: join(temp, 'run'), XDG_DATA_DIRS: join(temp, 'data'), XDG_CONFIG_DIRS: join(temp, 'config') };
function save(change = {}) {
  Object.assign(state, change);
  writeFileSync(journal + '.new', JSON.stringify(state) + '\n', { mode: 0o600 });
  renameSync(journal + '.new', journal);
}
function run(file, args) {
  return execFileSync(file, args, { env, cwd, encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'] });
}
function catalog() {
  return withCodex(codex, cwd, env, request => localCatalog(request, cwd));
}
async function inventory(installed) {
  return withCodex(codex, cwd, env, async request => {
    const { config } = await request('config/read', { cwd, includeLayers: false });
    assert(!config.mcp_servers?.mailaster, 'Expected plugin-provided MCP.');
    const catalog = await localCatalog(request, cwd);
    assert(catalog.market && catalog.plugin, 'MailAster marketplace or plugin missing.');
    assert.equal(catalog.market.interface?.displayName, 'MailAster');
    assert.equal(catalog.plugin.interface?.displayName, 'MailAster');
    assert.equal(catalog.plugin.installed, installed);
    if (installed) assert.equal(catalog.plugin.enabled, true);
    assert(catalog.plugin.interface?.logo && existsSync(catalog.plugin.interface.logo), 'Plugin icon missing.');
    return catalog;
  });
}

async function emptyAccountsInNewChat(directory = cwd) {
  return withCodex(codex, directory, env, async request => {
    const { config } = await request('config/read', { cwd: directory, includeLayers: false });
    assert(!config.mcp_servers?.mailaster, 'Manual registration still present in plugin-only project.');
    const start = await request('thread/start', { cwd: directory, ephemeral: true, approvalPolicy: 'never' });
    const id = start.thread.id;
    let server;
    for (let attempt = 0; attempt < 15; attempt++) {
      const info = await request('mcpServerStatus/list', { threadId: id });
      const sources = info.data.filter(row => row.serverInfo?.name === 'mailaster' || /mailaster/i.test(row.name));
      assert(sources.length <= 1, 'Duplicate MailAster registration.');
      if (sources[0]?.tools?.list_accounts) { server = sources[0]; break; }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    assert.equal(server?.serverInfo?.name, 'mailaster', 'Plugin MCP handshake missing.');
    assert.equal(server.serverInfo.version, '0.1.0-dev.13');
    assert.equal(Object.keys(server.tools).length, 16);
    assert(server.tools.read_email && server.tools.update_draft && server.tools.forward_email && server.tools.delivery_status && !server.tools.submit_internal, 'Incomplete MailAster inventory.');
    const result = await request('mcpServer/tool/call', { threadId: id, server: server.name, tool: 'list_accounts', arguments: {} });
    assert(!result.isError && result.content.length === 1 && /^No accounts configured\./i.test(result.content[0].text), 'Expected a fresh empty account list.');
    // Confirm the new preset is present in the installed worker, not just the
    // catalog. This fixture has no credential reference and cannot log in.
    assert.equal(readFileSync(accountFile, 'utf8'), settings);
    try {
      writeFileSync(accountFile, JSON.stringify({ accounts: {
        campus: { provider: 'imap', preset: 'fudan-mail', email: 'campus@example.com' },
      }}));
      const call = (tool, args) => request('mcpServer/tool/call', { threadId: id, server: server.name, tool, arguments: args });
      const listing = await call('list_accounts', {});
      assert(!listing.isError && listing.content[0].text.includes('(fudan-mail) [IMAP only'));
      const refused = await call('mark_read', { account: 'campus', message_id: 'synthetic', read: false });
      assert(refused.isError && refused.content[0].text.includes('only supports'), 'Unexpected unread permission.');
    } finally {
      writeFileSync(accountFile, settings);
    }
    return id;
  });
}

function legacyFixture() {
  // This registration uses the same package in read-only mode so the
  // legacy endpoint can be distinguished from the full user plugin.
  const original = '[mcp_servers.mailaster]\ncommand = ' + JSON.stringify(bin) + '\n[mcp_servers.mailaster.env]\n' +
    ['MAILASTER_CONFIG_DIR','MAILASTER_LOG_DIR','MAILASTER_DOWNLOAD_DIR'].map(k => k + ' = ' + JSON.stringify(env[k])).join('\n') +
    '\nMAILASTER_PROFILE = "read"\n';
  const override = '\n[plugins."mailaster@mailaster-local"]\nenabled = false\n';
  return { original, override };
}

async function checkExistingProject() {
  const project = join(temp, 'existing project');
  const configDir = join(project, '.codex');
  const configFile = join(configDir, 'config.toml');
  const homeConfig = join(codexHome, 'config.toml');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (!existsSync(join(project, '.git'))) run('/usr/bin/git', ['-C', project, 'init', '-q']);
  const trust = '[projects.' + JSON.stringify(project) + ']';
  if (!readFileSync(homeConfig, 'utf8').includes(trust)) appendFileSync(homeConfig, '\n' + trust + '\ntrust_level = "trusted"\n');
  const { original, override } = legacyFixture();
  if (!existsSync(configFile)) writeFileSync(configFile, original, { mode: 0o600, flag: 'wx' });
  assert([original, original + override].includes(readFileSync(configFile, 'utf8')));

  async function registrations() {
    return withCodex(codex, project, env, async request => {
      const { config } = await request('config/read', { cwd: project, includeLayers: false });
      assert.equal(config.mcp_servers?.mailaster?.env?.MAILASTER_PROFILE, 'read', 'Codex did not load the isolated legacy project.');
      const { thread } = await request('thread/start', { cwd: project, ephemeral: true, approvalPolicy: 'never' });
      for (let attempt = 0; attempt < 15; attempt++) {
        const info = await request('mcpServerStatus/list', { threadId: thread.id });
        const servers = info.data.filter(row => row.serverInfo?.name === 'mailaster' || /mailaster/i.test(row.name));
        if (servers.length && servers.every(row => row.tools?.list_accounts)) return servers;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      throw new Error('Previous project MCP handshake missing.');
    });
  }
  const onlyManual = rows => rows.length === 1 && rows[0].name === 'mailaster' && rows[0].serverInfo?.version === '0.1.0-dev.13' &&
    rows[0].tools.read_email && !rows[0].tools.update_draft;
  const alreadyOverridden = readFileSync(configFile, 'utf8') === original + override;
  if (!alreadyOverridden) {
    const servers = await registrations();
    if (onlyManual(servers)) return { initialCount: 1, projectPluginDisabled: false };
    save({ legacyInitialCount: servers.length });
    appendFileSync(configFile, override);
  }
  assert(onlyManual(await registrations()), 'The project-only plugin override did not preserve one explicit read-only registration.');
  assert.equal(readFileSync(configFile, 'utf8'), original + override);
  return { initialCount: state.legacyInitialCount, projectPluginDisabled: true };
}

const lock = join(temp, 'active-pid');
if (existsSync(lock)) {
  const pid = Number(readFileSync(lock, 'utf8'));
  assert(Number.isSafeInteger(pid) && pid > 0);
  let idle = false;
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') idle = true; else throw error; }
  assert(idle, '此沙箱已有验证进程。');
  rmSync(lock);
}
writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
let stage = 'prepare', complete = false;
try {
  accessSync(codex, constants.X_OK);
  if (!values.resume) {
    save();
    for (const dir of [codexHome, cwd, childTemp, accountDir, ...Object.entries(env).filter(([k]) => k.startsWith('XDG_')).map(([,v]) => v)]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    writeFileSync(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n', { mode: 0o600, flag: 'wx' });
    writeFileSync(accountFile, settings, { mode: 0o600 });
    writeFileSync(join(accountDir, 'synthetic-preservation-marker'), state.marker, { mode: 0o600 });
    const original = resolve(values.install);
    assert.equal(basename(original), 'install.command');
    assert(!existsSync(join(dirname(original), '.git')) && !existsSync(join(dirname(original), 'node_modules')), '请使用公开包的解压目录。');
    cpSync(dirname(original), download, { recursive: true });
  }
  if (!state.installerAttempted) {
    stage = 'install';
    save({ installerAttempted: true });
    run('/bin/bash', [join(download, 'install.command')]);
    save({ installerExitedSuccessfully: true });
  }
  if (!state.ready) {
    stage = 'isolated-paths';
    accessSync(bin, constants.X_OK);
    accessSync(helper, constants.R_OK);
    const config = JSON.parse(readFileSync(join(market, 'plugins/mailaster/.mcp.json'), 'utf8'));
    for (const key of ['MAILASTER_CONFIG_DIR', 'MAILASTER_LOG_DIR', 'MAILASTER_DOWNLOAD_DIR'])
      assert.equal(config.mcpServers.mailaster.env[key], env[key], 'Expected sandboxed ' + key);
    assert.equal(config.mcpServers.mailaster.command, bin);
    const first = await catalog();
    if (!first.plugin?.installed) {
      assert(!state.installerExitedSuccessfully, 'Installer exited successfully without installing its plugin.');
      run(process.execPath, [helper, 'enable', '--market', market, '--bin', bin, '--codex', codex]);
    }
    await inventory(true);
    save({ ready: true });
  }
  if (!state.discovered) {
    stage = 'plugin-discovery';
    const before = await catalog();
    if (before.plugin?.installed) await withCodex(codex, cwd, env, request => request('plugin/uninstall', { pluginId: before.plugin.id }));
    await inventory(false);
    save({ discovered: true });
  }
  if (!state.enabled) {
    stage = 'enable-twice';
    const args = [helper, 'enable', '--market', market, '--bin', bin, '--codex', codex];
    run(process.execPath, args);
    run(process.execPath, args);
    await inventory(true);
    save({ enabled: true });
  }
  if (existsSync(download)) renameSync(download, relocated);
  assert(existsSync(relocated));
  while (state.chats.length < 2) {
    stage = state.chats.length ? 'reopened-chat' : 'first-chat';
    const id = await emptyAccountsInNewChat();
    assert(!state.chats.includes(id), 'Expected a newly started chat.');
    save({ chats: [...state.chats, id] });
  }
  if (!state.legacy) {
    stage = 'existing-project-status';
    save({ legacy: await checkExistingProject() });
  }
  if (!state.migrated) {
    stage = 'existing-project-plugin-only';
    const project = join(temp, 'existing project');
    const config = join(project, '.codex/config.toml');
    const { original, override } = legacyFixture();
    // Model the owner's explicit switch inside this disposable fixture only.
    if (existsSync(config)) {
      assert.equal(realpathSync(config), config);
      assert.equal(readFileSync(config, 'utf8'), original + (state.legacy.projectPluginDisabled ? override : ''));
      rmSync(config);
    }
    const id = await emptyAccountsInNewChat(project);
    assert(!state.chats.includes(id));
    save({ migrated: true });
  }
  stage = 'uninstall';
  if (existsSync(uninstaller)) {
    save({ uninstallAttempted: true });
    run('/bin/bash', [uninstaller, '--yes']);
  }
  assert(state.uninstallAttempted, 'Installed uninstaller was never invoked.');
  assert(!existsSync(support), 'Installation files remain.');
  assert(!(await catalog()).market, 'Marketplace remains.');
  assert.equal(readFileSync(accountFile, 'utf8'), settings);
  assert.equal(readFileSync(join(accountDir, 'synthetic-preservation-marker'), 'utf8'), state.marker);
  console.log(JSON.stringify({ desktopAppServer: /\.app\/Contents\/Resources\//.test(codex), installerExecutions: 1,
    installerExitedSuccessfully: !!state.installerExitedSuccessfully, discoverableWhileUninstalled: true, repeatEnable: true,
    originalDownloadMoved: true, emptyAccountCallsInIndependentChats: 2, existingProject: state.legacy,
    migratedProjectPluginOnly: state.migrated, actualUninstaller: true, accountsPreserved: true }));
  complete = true;
} catch (error) {
  console.error('FAIL ' + stage + ': ' + error.message.split('\n')[0]);
  console.error('临时安装已保留。使用同一 TMPDIR 和 --resume 参数继续：' + JSON.stringify(temp));
  process.exitCode = 1;
} finally {
  rmSync(lock, { force: true });
  if (complete) rmSync(temp, { recursive: true, force: true });
}
