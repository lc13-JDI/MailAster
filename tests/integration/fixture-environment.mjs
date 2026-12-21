import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
const pythonFixture = fileURLToPath(new URL('./mail_fixture.py', import.meta.url));
export const clientFixture = fileURLToPath(new URL('./fixture-client.mjs', import.meta.url));

export async function startMailboxFixture() {
  const directory = mkdtempSync(join(process.cwd(), '临时文件_隔离协议_'));
  const config = join(directory, 'config');
  const cert = join(directory, 'loopback.pem');
  const key = join(directory, 'loopback.key');
  let service;
  async function close() {
    try {
      if (service && service.exitCode === null && service.signalCode === null) {
        const closed = new Promise(resolve => service.once('close', resolve));
        service.stdin.end();
        await closed;
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  try {
    mkdirSync(config, { mode: 0o700 });
    const certConfig = join(directory, 'openssl.cnf');
    writeFileSync(certConfig, [
      '[req]', 'distinguished_name=dn', 'x509_extensions=ext', 'prompt=no',
      '[dn]', 'CN=localhost', '[ext]', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      'basicConstraints=critical,CA:TRUE', 'extendedKeyUsage=serverAuth',
    ].join('\n'));
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-config', certConfig, '-keyout', key, '-out', cert]);
    service = spawn('python3', ['-B', pythonFixture, cert, key], { stdio: 'pipe' });
    service.stderr.on('data', buffer => process.stderr.write(buffer));
    const replies = createInterface({ input: service.stdout })[Symbol.asyncIterator]();
    await new Promise((resolve, reject) => { service.once('error', reject); service.once('spawn', resolve); });
    async function nextReply() {
      const output = await replies.next();
      if (output.done) throw new Error('The loopback IMAP/SMTP fixture stopped');
      return JSON.parse(output.value);
    }
    const ports = await nextReply();
    writeFileSync(join(config, 'fixture-ports.json'), JSON.stringify(ports));
    writeFileSync(join(config, 'accounts.json'), JSON.stringify({
      accounts: Object.fromEntries(['sender', 'receiver', 'copy'].map(alias => [alias, {
        provider: 'imap', email: alias + '@example.com', host: '127.0.0.1', port: ports.imap,
        smtpHost: '127.0.0.1', smtpPort: ports.smtp, allowedRecipients: ['@example.com'],
        selfAliases: alias === 'sender' ? ['alternate@example.com'] : [],
      }])),
    }));
    const env = {
      PATH: process.env.PATH || '', MAILASTER_CONFIG_DIR: config, MAILASTER_LOG_DIR: join(directory, 'logs'),
      NODE_EXTRA_CA_CERTS: cert, MAILASTER_DOWNLOAD_DIR: join(directory, 'invoices'),
    };
    return {
      directory, env, close,
      async control(request) {
        service.stdin.write(JSON.stringify(request) + '\n');
        return nextReply();
      },
      // Historical archive/recovery checks drive the loopback adapter directly.
      // It is never registered as an MCP tool.
      async archiveClient() {
        const client=await this.client();
        const call=client.callTool.bind(client);
        client.callTool=async (request,...rest)=>{
          if(request.name!=="fixture_review") return call(request,...rest);
          const id=request.arguments.pending_id;
          if(!/^[0-9a-f]{8}$/.test(id)) throw Error("Invalid fixture review");
          const result=await run(process.execPath,[clientFixture,"approve",id],{env}).catch(e=>e);
          return {content:[{type:"text",text:result.stdout}],isError:Boolean(result.code)};
        };
        return client;
      },
      async client() {
        const client = new Client({ name: 'isolated-protocol-tests', version: '1' });
        await client.connect(new StdioClientTransport({
          command: process.execPath, args: [clientFixture, 'stdio'], env, stderr: 'inherit',
        }));
        return client;
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}
