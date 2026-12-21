import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const marketName = 'mailaster-local';
const pluginName = 'mailaster';
const manifest = '.agents/plugins/marketplace.json';

export async function withCodex(executable, cwd, env, action) {
  const proc = spawn(executable, ['app-server', '--stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const ended = new Promise(resolve => proc.once('close', resolve));
  const replies = new Map();
  let nextId = 0;
  function failAll() {
    for (const reply of replies.values()) reply.reject(new Error('Codex app-server 已断开。'));
    replies.clear();
  }
  proc.on('error', failAll);
  proc.on('close', failAll);
  proc.stdin.on('error', failAll);
  const reader = createInterface({ input: proc.stdout });
  reader.on('line', line => {
    let response;
    try { response = JSON.parse(line); } catch { return; }
    const pending = replies.get(response.id);
    if (!pending) return;
    replies.delete(response.id);
    if (response.error) pending.reject(new Error('Codex ' + pending.method + ' 失败 (' + response.error.code + ')。'));
    else pending.resolve(response.result);
  });
  async function request(method, params) {
    if (proc.exitCode !== null || proc.signalCode) throw new Error('Codex app-server 已退出。');
    const id = ++nextId;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        replies.set(id, { method, resolve, reject });
        timer = setTimeout(() => reject(new Error('Codex ' + method + ' 等待超时。')), 45_000);
        proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    } finally { clearTimeout(timer); replies.delete(id); }
  }
  try {
    await request('initialize', { clientInfo: { name: 'mailaster-installer', version: '1' }, capabilities: { experimentalApi: true } });
    proc.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return await action(request);
  } finally {
    reader.close();
    proc.stdin.end();
    proc.kill('SIGTERM');
    const kill = setTimeout(() => proc.kill('SIGKILL'), 2000);
    try { await ended; } finally { clearTimeout(kill); }
  }
}

export async function localCatalog(request, cwd) {
  const { marketplaces, marketplaceLoadErrors } = await request('plugin/list', { cwds: [cwd], marketplaceKinds: ['local'] });
  const matches = marketplaces.filter(market => market.name === marketName);
  if (matches.length > 1) throw new Error('Codex 中存在多个同名 MailAster 来源。');
  const market = matches[0];
  const plugins = market?.plugins.filter(item => item.name === pluginName) ?? [];
  if (market && (plugins.length !== 1 || !market.path)) throw new Error('MailAster 本地来源的插件清单不完整。');
  if (marketplaceLoadErrors?.some(error => error.marketplaceName === marketName)) throw new Error('MailAster 本地来源未能读取。');
  return { market, plugin: plugins[0] };
}

function canonical(file) {
  return existsSync(file) ? realpathSync(file) : resolve(file);
}

export function launcherConfig(bin, env = process.env, previous = {}) {
  const home = env.HOME || homedir();
  if (!isAbsolute(home)) throw new Error('用户目录必须是绝对路径。');
  const config = env.MAILASTER_CONFIG_DIR || previous.MAILASTER_CONFIG_DIR || join(home, '.mailaster');
  const paths = { MAILASTER_CONFIG_DIR: config, MAILASTER_LOG_DIR: env.MAILASTER_LOG_DIR ||
      (config === previous.MAILASTER_CONFIG_DIR && previous.MAILASTER_LOG_DIR) || config,
    MAILASTER_DOWNLOAD_DIR: env.MAILASTER_DOWNLOAD_DIR || previous.MAILASTER_DOWNLOAD_DIR || join(home, 'Downloads/mailaster') };
  if (!isAbsolute(bin) || !Object.values(paths).every(p=>isAbsolute(p) && !/[\r\n\0]/.test(p))) throw new Error('程序和数据目录须为绝对路径。');
  return JSON.stringify({ mcpServers: { mailaster: { command: bin, args: [], tool_timeout_sec: 900, env: paths } } }, null, 2) + '\n';
}

function configureLauncher(market, bin, env) {
  accessSync(bin, constants.X_OK);
  const file = join(market, 'plugins/mailaster/.mcp.json');
  const content = launcherConfig(bin, env, JSON.parse(readFileSync(file,'utf8')).mcpServers.mailaster.env);
  if (readFileSync(file, 'utf8') === content) return;
  const temp = file + '.' + randomUUID();
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

export async function managePlugin(mode, { market, bin, codex, cwd = process.cwd(), env = process.env }) {
  if (!['enable', 'disable'].includes(mode) || !market || !isAbsolute(market) || !codex || !isAbsolute(codex) ||
      (mode === 'enable' && (!bin || !isAbsolute(bin)))) throw new Error('请提供绝对的 Codex、插件来源和程序入口路径。');
  const ownManifest = canonical(join(market, manifest));
  // Only the installed, private marketplace copy is personalized to this user.
  if (mode === 'enable') {
    const description = JSON.parse(readFileSync(ownManifest, 'utf8'));
    if (description.name !== marketName || description.plugins?.length !== 1 ||
        description.plugins[0].source?.path !== './plugins/mailaster') throw new Error('无效的 MailAster 本地来源。');
    configureLauncher(market, bin, env);
  }
  return withCodex(codex, cwd, env, async request => {
    let catalog = await localCatalog(request, cwd);
    function checkOwner() {
      if (catalog.market && canonical(catalog.market.path) !== ownManifest)
        throw new Error('此 Mac 上已有其他位置的同名 MailAster 来源。请先核对 Codex 中的来源位置。');
    }
    checkOwner();
    if (mode === 'disable') {
      if (!catalog.market) return '来源已移除。';
      if (catalog.plugin.installed) await request('plugin/uninstall', { pluginId: catalog.plugin.id });
      await request('marketplace/remove', { marketplaceName: marketName });
      return '已移除 MailAster 插件和本地来源。';
    }
    if (!catalog.market) {
      const added = await request('marketplace/add', { source: canonical(market) });
      if (added.marketplaceName !== marketName) throw new Error('添加的市场名称不符。');
      catalog = await localCatalog(request, cwd);
      checkOwner();
    }
    if (!catalog.plugin) throw new Error('Codex 尚未发现 MailAster 插件。');
    const { config } = await request('config/read', { cwd, includeLayers: false });
    if (config.mcp_servers?.mailaster && !catalog.plugin.installed)
      return '已添加插件来源。本项目已有 MailAster MCP 配置，继续使用原入口。';
    // Refresh the cached manifest and registration even if the previous version is enabled.
    await request('plugin/install', { marketplacePath: catalog.market.path, pluginName });
    return 'MailAster 插件已安装。请重新打开 Codex，在新聊天中列出已绑定的邮箱。';
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      market: { type: 'string' }, bin: { type: 'string' }, codex: { type: 'string' },
    } });
    if (positionals.length !== 1) throw new Error('用法：manage-codex-plugin.mjs enable|disable --market PATH --codex PATH [--bin PATH]');
    console.log(await managePlugin(positionals[0], values));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
