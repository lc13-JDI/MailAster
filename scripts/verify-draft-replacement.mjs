// Portable macOS C3 check. Each CLI tool call below has its own native process and IMAP connection.
// Usage: node verify-draft-replacement.mjs <installed mailaster> <persistent private results directory> [--verify-only]
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const releases = new Map([
  ['0.1.0-dev.6', ['e57c5ea4a3085d2edecad4c638965897b7de70386f21ffc388867796cc802a0d', '731c3f26cabd8d9031243921ee54b474fd8f4521f224292553a3c1e45a413bf2']],
  ['0.1.0-dev.7', ['6b5949ba1fa173ce6036567816dfee5d66ff6a9077a0c98e816b93f6eee317d7', '4a5a8df8aede461e8aaf042051ad9382cab05a869aa42d46f4842b6f220fc6f4']],
]);
const safeTools = new Set(['list_labels', 'search_emails', 'create_draft', 'read_email', 'update_draft', 'download_attachment']);
const filename = '验收附件.txt';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const fail = (stage) => { throw new Error(stage); };
const need = (condition, stage) => { if (!condition) fail(stage); };

function privateDir(path) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const s = lstatSync(path);
  need(s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077), 'state-directory-must-be-private');
}

function readPrivate(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    need(s.isFile() && s.uid === process.getuid() && !(s.mode & 0o077), 'invalid-private-record');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

function save(path, obj) {
  const tmp = path + '.' + randomUUID();
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(obj) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force:true }); }
}

// A claim is permanent for this run. After an interruption, observe the mailbox;
// never repeat an APPEND or edit just because its reply did not reach the client.
function claim(path, obj) {
  try { writeFileSync(path, JSON.stringify(obj) + '\n', { flag:'wx', mode:0o600, flush:true }); return true; }
  catch (err) { if (err.code === 'EEXIST') return false; throw err; }
}

function unpack(text) {
  const values = [];
  const frame = text.replace(/\[UNTRUSTED_([A-Z_]+)_([a-f0-9]{8})\]\n([\s\S]*?)\n\[\/UNTRUSTED_\1_\2\]/g,
    (_, name, nonce, value) => '<' + name + ':' + (values.push(value)-1) + '>');
  need(!frame.includes('[UNTRUSTED_'), 'incomplete-tool-response');
  function fields(part, name) {
    return [...part.matchAll(new RegExp('<'+name+':(\\d+)>','g'))].map(m => values[Number(m[1])]);
  }
  function one(part, name) {
    const found = fields(part, name);
    need(found.length === 1, 'missing-or-ambiguous-tool-field');
    return found[0];
  }
  return { frame, fields, one };
}

function identity(id, accountId, folder) {
  const match = /^(?:imap|draft)-([a-zA-Z0-9_-]+)$/.exec(id);
  need(match, 'invalid-mailbox-handle');
  const payload = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
  need(Array.isArray(payload) && payload.length === 4 && payload[0] === accountId && payload[1] === folder &&
    /^[1-9]\d*$/.test(payload[2]) && Number(payload[2]) <= 0xffffffff &&
    Number.isInteger(payload[3]) && payload[3] > 0 && payload[3] <= 0xffffffff, 'mailbox-identity-changed');
  return { generation:payload[2], uid:payload[3] };
}

function responseError(text) {
  for (const [part, name] of [
    ['expected active version was missing','missing-expected-version'], ['extra active version','extra-active-version'],
    ['Replacement draft could not be verified','unverified-replacement'], ['UIDVALIDITY','mailbox-generation-changed'],
    ['Keychain','credential-access-failed'], ['authentication rejected','imap-authentication-rejected'],
    ['Could not identify this message\'s envelope','uid-not-readable'], ['Draft was removed','uid-not-readable'],
  ]) { if (text.includes(part)) return name; }
  return 'unverified-tool-failure';
}

// The read tool formats one address as either a bare mailbox or a display name
// and mailbox. Reject lists, disguised addresses, and controls in the display.
function singleMailbox(field) {
  const bare = /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/;
  const formatted = /^([^<>@,;:"\\\p{C}]+) <([^<>]+)>$/u.exec(field);
  const address = formatted ? formatted[2] : field;
  return bare.test(address) ? address.toLowerCase() : null;
}

export async function verifyDraftReplacement({ call, config, alias, preset, peerEmail, stateDir, verifyOnly = false }) {
  const report = { provider:preset, passed:false, stage:'binding', oldUnreadable:false, finalUnique:false, finalAttachmentVerified:false };
  let temp;
  try {
    need(['qq','fudan'].includes(preset) && config?.preset === preset && config.provider === 'imap' && !config.unlinking &&
      typeof config.accountId === 'string' && config.accountId && config.credentialRef && typeof config.email === 'string', 'invalid-binding');
    const primary = config.email.toLowerCase();
    need(typeof peerEmail === 'string' && singleMailbox(peerEmail) === peerEmail && peerEmail !== primary, 'invalid-peer-binding');
    const directory = join(stateDir, preset);
    const proof = join(directory,'case.json');
    if (verifyOnly) need(existsSync(proof), 'no-existing-draft-case');
    privateDir(directory);
    const owner = sha(JSON.stringify([alias,config.accountId,config.email.toLowerCase(),preset]));
    if (!verifyOnly) claim(proof, { schema:1, owner, token:randomUUID() });
    const saved = readPrivate(proof);
    need(saved.schema === 1 && saved.owner === owner && /^[a-f0-9-]{36}$/.test(saved.token), 'binding-or-case-changed');
    const subject = 'MailAster C3 ' + saved.token;
    const body = n => 'MailAster 空收件人草稿验收，第 ' + n + ' 版，编号 ' + saved.token + '。';
    const attachment = n => Buffer.from('MailAster 合成附件\r\n版本 '+ n +'\r\n'+saved.token+'\r\n','utf8');
    const created = join(directory, 'create.once'), edited = join(directory, 'edit.once');
    const firstRecord = join(directory, 'initial.json'), finalRecord = join(directory, 'final.json');
    if (verifyOnly) need([created,edited,firstRecord,finalRecord].every(existsSync), 'no-existing-final-draft');
    temp = mkdtempSync(join(directory, '临时文件_草稿校验_'));
    const downloadDir = join(temp, 'downloads');
    mkdirSync(downloadDir, { mode:0o700 });
    async function rpc(tool, args) {
      need(safeTools.has(tool) && !(verifyOnly && ['create_draft','update_draft'].includes(tool)), 'unsupported-test-tool');
      return call(tool, { account:alias, ...args }, downloadDir);
    }
    async function ok(tool, args) {
      const reply = await rpc(tool, args);
      if (!reply.ok) fail(responseError(reply.text));
      return reply.text;
    }
    const labels = unpack(await ok('list_labels', {}));
    const folders = labels.fields(labels.frame,'FOLDER').filter(f => /^(?:drafts?|草稿箱?)$/i.test(f));
    need(folders.length === 1, 'draft-folder-ambiguous');
    const folder = folders[0];
    async function matches() {
      const found = [], seen = new Set();
      let cursor;
      do {
        const page = unpack(await ok('search_emails', { folder, subject, max_results:100, ...(cursor ? {cursor} : {}) }));
        for (const row of page.frame.split(/(?=^\*\*imap-[A-Za-z0-9_-]+\*\* \|)/m)) {
          const id = /^\*\*(imap-[A-Za-z0-9_-]+)\*\* \|/.exec(row)?.[1];
          if (!id || page.one(row,'SUBJECT') !== subject) continue;
          identity(id,config.accountId,folder);
          const draft = id.replace(/^imap-/,'draft-');
          need(!found.includes(draft),'duplicate-search-row');
          found.push(draft);
        }
        const next = [...page.frame.matchAll(/^Next cursor: ([\w.-]+)$/gm)];
        need(next.length === 1 && !seen.has(next[0][1]), 'incomplete-search');
        cursor = next[0][1]; seen.add(cursor);
      } while (cursor !== 'none');
      return found;
    }
    async function observe(id) {
      const msg = unpack(await ok('read_email',{message_id:id}));
      const text = msg.one(msg.frame,'EMAIL_CONTENT').replace(/\r\n/g,'\n').replace(/\n+$/,'');
      need(msg.one(msg.frame,'SUBJECT') === subject && msg.one(msg.frame,'FROM_ADDRESSES').toLowerCase() === primary &&
        !msg.fields(msg.frame,'CC').length && !msg.fields(msg.frame,'BCC').length, 'unexpected-envelope-or-subject');
      const names = msg.fields(msg.frame,'FILENAME');
      need(names.length === 1 && names[0] === filename, 'attachment-list-mismatch');
      const n = text === body(1) ? 1 : text === body(2) ? 2 : 0;
      need(n !== 0, 'unexpected-body');
      const to = msg.one(msg.frame,'TO');
      if (n === 1) {
        // Both providers returned this ENVELOPE after a create request with no
        // recipients. Record the display without inferring the stored MIME header.
        const selfProjection = primary.split('@')[0] + ' <' + primary + '>';
        need(to === '' || to.toLowerCase() === selfProjection, 'unexpected-initial-recipient');
        report.initialTo = to === '' ? 'empty' : 'self-projection';
      } else {
        need(singleMailbox(to) === peerEmail, 'unexpected-final-recipient');
        report.finalTo = 'peer';
      }
      const part = JSON.parse(await ok('download_attachment',{message_id:id,attachment_id:filename,save_to:downloadDir}));
      const path = realpathSync(part.path), rel = relative(realpathSync(downloadDir),path);
      need(rel && !rel.startsWith('..'+sep) && !isAbsolute(rel) && basename(path) === filename &&
        ['downloaded','exists'].includes(part.status) && part.filename === filename &&
        lstatSync(part.path).isFile() && readFileSync(path).equals(attachment(n)), 'attachment-bytes-mismatch');
      return n;
    }
    async function mutate(tool, id, n) {
      const file = join(temp, filename);
      writeFileSync(file,attachment(n),{mode:0o600});
      const text = await ok(tool,{ ...(id ? {draft_id:id} : {}), to:n === 1 ? [] : [peerEmail], cc:[], bcc:[], subject, body:body(n)+'\r\n', attachments:[file] });
      const next = /Draft ID: (draft-[\w-]+)\b/.exec(text)?.[1];
      identity(next,config.accountId,folder);
      return next;
    }

    async function inspectVersions(handles) {
      report.matchingDrafts = handles.length;
      const versions = [];
      for (const handle of handles) versions.push(await observe(handle));
      report.initialCopies = versions.filter(v => v === 1).length;
      report.finalCopies = versions.filter(v => v === 2).length;
    }

    report.stage = 'locate-run-drafts';
    let found = await matches();
    report.matchingDrafts = found.length;
    const alreadyAttempted = existsSync(created);
    if (!alreadyAttempted) {
      need(!verifyOnly, 'no-existing-final-draft');
      need(!found.length, 'unexpected-existing-marker');
      report.stage = 'create';
      need(claim(created, {requested:true}), 'creation-already-claimed');
      let initial;
      try { initial = await mutate('create_draft',undefined,1); }
      catch (err) {
        report.error = knownError(err);
        report.stage = 'inspect-after-create';
        await inspectVersions(await matches());
        return report;
      }
      save(firstRecord,{id:initial});
      found = await matches();
      report.matchingDrafts = found.length;
    }
    if (found.length !== 1) {
      await inspectVersions(found);
      fail(found.length ? 'multiple-versions-preserved' : 'no-matching-draft-after-create');
    }
    const current = found[0];
    report.stage = 'reconnect-and-read';
    let n = await observe(current);
    if (verifyOnly) need(n === 2, 'no-existing-final-draft');
    let initial = existsSync(firstRecord) ? readPrivate(firstRecord).id : undefined;
    if (n === 1 && !initial && existsSync(created) && !existsSync(edited)) {
      initial = current;
      save(firstRecord,{id:initial});
    }
    need(initial, 'initial-uid-unverified');
    const old = identity(initial,config.accountId,folder);
    let final = current;
    if (n === 1) {
      need(current === initial,'different-initial-uid');
      report.initialAttachmentVerified = true;
      report.stage = 'update';
      need(claim(edited,{initial,initialTo:report.initialTo,peerHash:sha(peerEmail)}), 'update-already-attempted-no-retry');
      try {
        final = await mutate('update_draft',initial,2);
        save(finalRecord,{id:final});
      } catch (err) {
        // An error after APPEND can leave both versions. Inspect only this case, then stop.
        report.error = knownError(err);
        report.stage = 'inspect-after-edit';
        await inspectVersions(await matches());
        return report;
      }
    } else {
      const receipt = existsSync(edited) ? readPrivate(edited) : null;
      need(receipt?.initial === initial && receipt.peerHash === sha(peerEmail) &&
        ['empty','self-projection'].includes(receipt.initialTo),'unclaimed-final-version');
      report.initialTo = receipt.initialTo;
      if (existsSync(finalRecord)) need(readPrivate(finalRecord).id === final,'different-final-uid');
      else {
        need(!verifyOnly, 'no-existing-final-draft');
        save(finalRecord,{id:final});
      }
      report.initialAttachmentVerified = true; // The durable edit claim is written only after the initial byte comparison.
    }
    const newer = identity(final,config.accountId,folder);
    need(old.generation === newer.generation && newer.uid > old.uid,'final-uid-not-newer');
    report.stage = 'verify-reconnected-final';
    need(await observe(final) === 2,'final-body-mismatch');
    report.finalAttachmentVerified = true;
    found = await matches();
    report.matchingDrafts = found.length;
    need(found.length === 1 && found[0] === final,'final-version-not-unique');
    report.finalUnique = true;
    report.stage = 'verify-old-uid';
    const gone = await rpc('read_email',{message_id:initial});
    need(!gone.ok && responseError(gone.text) === 'uid-not-readable','old-uid-still-readable-or-failure-ambiguous');
    report.oldUnreadable = true;
    report.stage = 'complete';
    report.passed = true;
  } catch (err) {
    report.error = knownError(err);
  } finally {
    if (temp) rmSync(temp,{recursive:true,force:true});
  }
  return report;
}

function knownError(err) {
  const msg = err instanceof Error ? err.message : '';
  return /^[a-z][a-z-]{1,80}$/.test(msg) ? msg : 'local-or-protocol-error';
}

function nativeCall(binary) {
  return (tool, args, downloadDir) => {
    need(safeTools.has(tool),'unsupported-test-tool');
    const p = spawnSync(binary,['tool',tool],{input:JSON.stringify(args),encoding:'utf8',timeout:90_000,maxBuffer:8*1024*1024,
      env:{...process.env,MAILASTER_DOWNLOAD_DIR:downloadDir},stdio:['pipe','pipe','pipe']});
    if (p.error || p.signal) fail('native-call-interrupted');
    const result = JSON.parse(p.stdout);
    need(result.content?.length === 1 && result.content[0].type === 'text','invalid-native-response');
    return { ok:p.status === 0 && !result.isError, text:result.content[0].text };
  };
}

function authorizedPeer(configDir, alias, config) {
  const accounts = json(join(configDir,'accounts.json')).accounts;
  const policy = readPrivate(join(configDir,'internal-sending.json'));
  const members = policy.members;
  need(policy.version === 1 && Array.isArray(members) && members.length === 3 &&
    ['qq','fudan','163'].every(preset => members.some(m => m.preset === preset)) &&
    new Set(members.map(m => m.accountId)).size === 3 && new Set(members.map(m => m.email)).size === 3, 'invalid-local-group');
  for (const m of members) {
    const bound = accounts[m.alias];
    need(bound?.provider === 'imap' && !bound.unlinking && bound.credentialRef && bound.accountId &&
      bound.preset === m.preset && bound.accountId === m.accountId && bound.email.toLowerCase() === m.email, 'group-binding-changed');
  }
  need(members.some(m => m.alias === alias && m.accountId === config.accountId && m.email === config.email.toLowerCase()), 'group-binding-changed');
  return members.find(m => m.preset === (config.preset === 'qq' ? 'fudan' : 'qq')).email;
}

async function main() {
  const [binary,stateDir,mode,...extra] = process.argv.slice(2);
  const verifyOnly = mode === '--verify-only';
  need(!extra.length && (!mode || verifyOnly) && isAbsolute(binary) && isAbsolute(stateDir) && isAbsolute(process.env.MAILASTER_CONFIG_DIR??''), 'invalid-local-arguments');
  const native = realpathSync(binary);
  const hashes = releases.get(json(join(dirname(dirname(native)),'package.json')).version);
  need(basename(native) === 'mailaster' && hashes && sha(readFileSync(native)) === hashes[0] &&
    sha(readFileSync(join(dirname(native),'mailaster-worker.cjs'))) === hashes[1] &&
    spawnSync('/usr/bin/codesign',['--verify','--strict',native],{stdio:'ignore'}).status === 0,'unexpected-release');
  privateDir(stateDir);
  const accounts = json(join(process.env.MAILASTER_CONFIG_DIR,'accounts.json')).accounts;
  const call = nativeCall(binary);
  let passed = true;
  for (const preset of ['qq','fudan']) {
    const entries = Object.entries(accounts).filter(([,account]) => account.provider === 'imap' && account.preset === preset);
    let result;
    try {
      need(entries.length === 1,'expected-one-binding');
      const [alias,config] = entries[0];
      const peerEmail = authorizedPeer(process.env.MAILASTER_CONFIG_DIR,alias,config);
      const checkedCall = (tool,args,dir) => {
        if (tool === 'create_draft' || tool === 'update_draft') {
          need(authorizedPeer(process.env.MAILASTER_CONFIG_DIR,alias,config) === peerEmail,'group-binding-changed');
        }
        return call(tool,args,dir);
      };
      result = await verifyDraftReplacement({call:checkedCall,alias,config,preset,peerEmail,stateDir,verifyOnly});
    } catch (err) { result = {provider:preset,passed:false,stage:'binding',error:knownError(err)}; }
    save(join(stateDir,preset+'-report.json'),result);
    console.log(JSON.stringify(result));
    passed &&= result.passed;
  }
  if (!passed) process.exitCode=1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.log(JSON.stringify({passed:false,stage:'startup',error:knownError(err)})); process.exitCode=1; });
}
