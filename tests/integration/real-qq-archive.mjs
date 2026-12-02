// Standalone macOS acceptance. Only --run may prepare or submit; --verify never sends.
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const version = '0.1.0-dev.6';
const releases = new Map([
  [version, ['e57c5ea4a3085d2edecad4c638965897b7de70386f21ffc388867796cc802a0d', '731c3f26cabd8d9031243921ee54b474fd8f4521f224292553a3c1e45a413bf2']],
  ['0.1.0-dev.7', ['6b5949ba1fa173ce6036567816dfee5d66ff6a9077a0c98e816b93f6eee317d7', '4a5a8df8aede461e8aaf042051ad9382cab05a869aa42d46f4842b6f220fc6f4']],
]);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function requireMatch(condition, detail) { if (!condition) throw Error(detail); }

function bindings(dir, route) {
  const policyFile = join(dir, 'internal-sending.json');
  const stat = lstatSync(policyFile);
  requireMatch(stat.isFile() && !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid()), 'private-policy');
  const policy = read(policyFile);
  const accounts = read(join(dir, 'accounts.json')).accounts;
  requireMatch(policy.version === 1 && policy.members.length === 3, 'three-bindings');
  const group = new Map();
  for (const member of policy.members) {
    const a = accounts[member.alias];
    requireMatch(a?.provider === 'imap' && !a.unlinking && a.credentialRef && a.accountId &&
      a.accountId === member.accountId && a.preset === member.preset && a.email.toLowerCase() === member.email &&
      !group.has(a.preset), 'binding-mismatch');
    group.set(a.preset, member);
  }
  requireMatch(['qq','fudan','163'].every(k => group.has(k)) &&
    new Set(policy.members.map(m => m.accountId)).size === 3 && new Set(policy.members.map(m => m.email)).size === 3, 'three-distinct-bindings');
  const sender = group.get(route), peer = group.get(route === 'qq' ? 'fudan' : 'qq');
  requireMatch(group.get('qq').email.endsWith('@qq.com') && !accounts[sender.alias].readOnly && !accounts[sender.alias].draftsOnly &&
    (accounts[sender.alias].sentArchive ?? 'server') === 'server', 'server-archive-required');
  return { sender, peer, scope: digest(JSON.stringify(['qq','fudan','163'].map(k => group.get(k)))) };
}

function update(path, journal) {
  const tmp = path + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(journal), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

// Strip all mail data before interpreting tool-generated result IDs or cursors.
function unpack(text) {
  const data = [];
  const frame = text.replace(/\[UNTRUSTED_([A-Z_]+)_([0-9a-f]{8})\]\n([\s\S]*?)\n\[\/UNTRUSTED_\1_\2\]/g,
    (_all, type, _nonce, value) => '<' + type + ':' + (data.push(value)-1) + '>');
  requireMatch(!frame.includes('[UNTRUSTED_'), 'incomplete-mail-fields');
  const values = (part, name) => [...part.matchAll(new RegExp('<' + name + ':(\\d+)>','g'))].map(m => data[Number(m[1])]);
  const field = (part, name) => { const v = values(part, name); requireMatch(v.length === 1, 'ambiguous-field'); return v[0]; };
  return { frame, values, field };
}

function singleAddress(text) {
  const val = text.trim().toLowerCase();
  const m = /^(?:[^<>@,]*<([^<>\s]+@[^<>\s]+)>|([^<>\s,]+@[^<>\s,]+))$/.exec(val);
  return m?.[1] ?? m?.[2];
}

function bodyEnding(text) {
  const ending = /(?:\r\n|\n)*$/.exec(text)[0];
  const crlf = (ending.match(/\r\n/g) || []).length;
  return { crlf, lf:ending.length - 2*crlf };
}

async function copies(call, account, folder, sender, peer, subject, body, created) {
  const args = { account: account.alias, folder, sender: sender.email, subject,
    since: new Date(created - 86400000).toISOString(), before: new Date(Date.now() + 86400000).toISOString(), max_results: 100 };
  const handles = [], cursors = new Set();
  do {
    const v = unpack(await call('search_emails', args));
    for (const row of v.frame.split(/(?=^\*\*imap-[\w-]+\*\* \|)/m)) {
      const id = /^\*\*(imap-[\w-]+)\*\* \|/.exec(row)?.[1];
      if (!id || v.field(row,'SUBJECT') !== subject) continue;
      const [owner,box,validity,uid] = JSON.parse(Buffer.from(id.slice(5),'base64url').toString());
      requireMatch(owner === account.accountId && box === folder && /^[1-9]\d*$/.test(validity) && Number.isSafeInteger(uid) &&
        uid > 0 && singleAddress(v.field(row,'FROM')) === sender.email && !handles.includes(id), 'search-scope');
      handles.push(id);
    }
    const matches = [...v.frame.matchAll(/^Next cursor: ([\w.-]+)$/gm)];
    requireMatch(matches.length === 1 && !cursors.has(matches[0][1]), 'search-cursor');
    args.cursor = matches[0][1];
    cursors.add(args.cursor);
  } while (args.cursor !== 'none');
  if (handles.length !== 1) return { count: handles.length, verified: false };
  const v = unpack(await call('read_email', { account: account.alias, message_id: handles[0] }));
  const text = v.field(v.frame,'EMAIL_CONTENT');
  const visibleText = x => x.replace(/(?:\r\n|\n)+$/, '');
  const exactBody = text === body;
  const textWithoutFinalBreaksMatches = visibleText(text) === visibleText(body);
  const subjectAndAddressesMatch = v.field(v.frame,'SUBJECT') === subject && singleAddress(v.field(v.frame,'FROM_ADDRESSES')) === sender.email &&
    singleAddress(v.field(v.frame,'TO')) === peer.email && ['CC','BCC','FILENAME'].every(k => !v.values(v.frame,k).length) &&
    ['DATE','RECEIVED_AT'].every(k => Number.isFinite(Date.parse(v.field(v.frame,k))));
  const identified = subjectAndAddressesMatch && textWithoutFinalBreaksMatches;
  return { count:1, identified, verified:identified && exactBody, exactBody, textWithoutFinalBreaksMatches,
    bodyEnding:bodyEnding(text), id:v.field(v.frame,'MESSAGE_ID'), handle:handles[0] };
}

export async function verifyQqArchive({ configDir, call, verifyArchive, inspectArchive, run = false, waitMs = 30000, route = 'qq' }) {
  requireMatch(['qq','fudan'].includes(route), 'invalid-route');
  const { sender, peer, scope } = bindings(configDir, route);
  const routeName = route === 'qq' ? 'qq-fudan' : 'fudan-qq';
  const path = join(configDir, 'acceptance-' + routeName + '-archive.json');
  let note, creator = false;
  if (!existsSync(path)) {
    requireMatch(run, 'no-existing-request');
    note = { scope, marker: randomUUID(), created: Date.now() };
    try {
      writeFileSync(path, JSON.stringify(note), { mode:0o600, flag:'wx', flush:true });
      creator = true;
    } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  if (!creator) {
    const stat = lstatSync(path);
    requireMatch(stat.isFile() && !(stat.mode & 0o077), 'private-journal');
    note = read(path);
  }
  requireMatch(note.scope === scope && uuid.test(note.marker) && Number.isFinite(note.created), 'journal-scope');
  const subject = 'MailAster ' + (route === 'qq' ? 'QQ' : 'Fudan') + ' archive ' + note.marker;
  const body = '这是 QQ 与复旦测试邮箱之间的一封归档验收邮件。核验编号 ' + note.marker + '。\r\n';
  const pendingDir = join(configDir,'pending');
  const matches = p => p.account === sender.alias && p.accountId === sender.accountId && p.accountEmail.toLowerCase() === sender.email &&
    (!p.from || singleAddress(p.from) === sender.email) && p.tool === 'send_email' && p.action.kind === 'send' && p.subject === subject && p.body === body &&
    !p.html && p.to.length === 1 && singleAddress(p.to[0]) === peer.email && !p.cc.length && !p.bcc.length && !p.attachments.length &&
    p.reason === 'approval' && p.taintedBy === undefined;
  if (!note.id) {
    if (creator) {
      const result = await call('send_email',{account:sender.alias,to:[peer.email],subject,body,confirm_new_recipient:true});
      const id = /Pending id: ([0-9a-f]{8})\b/.exec(result)?.[1];
      requireMatch(id && result.includes('submit_internal'), 'request-not-authorized-for-internal-submission');
      note.id = id;
    } else {
      // A previous process may have lost the queue acknowledgement. Locate its exact frozen request. Never prepare another.
      const hits = existsSync(pendingDir) ? readdirSync(pendingDir).filter(n => /^[0-9a-f]{8}\.json$/.test(n)).map(n => read(join(pendingDir,n)))
        .filter(p => p.subject === subject && matches(p)) : [];
      requireMatch(hits.length === 1, 'queue-acknowledgement-uncertain');
      note.id = hits[0].id;
    }
    update(path,note);
  }
  requireMatch(/^[0-9a-f]{8}$/.test(note.id), 'invalid-request');
  const receiptDir = join(configDir,'submissions',note.id);
  const status = join(receiptDir,'status.json');
  const report = { passed:false, filingPassed:false, route:routeName, request:note.id, smtp:'pending', received:'not-checked', sentCopy:'not-checked', archive:'not-checked', archiveBeforeCheck:'not-checked', archiveVerificationAttempted:false, serverMarker:route === 'qq' ? 'not-directly-observed' : 'not-applicable' };
  if (!existsSync(status)) {
    requireMatch(!existsSync(receiptDir), 'incomplete-claim-check-status');
    const frozen = read(join(pendingDir,note.id+'.json'));
    requireMatch(frozen.id === note.id && matches(frozen), 'frozen-request-changed');
    if (!run) return report;
    try { await call('submit_internal',{account:sender.alias,pending_id:note.id}); }
    catch (err) { if (!existsSync(status)) throw err; }
  }
  let state = read(status);
  requireMatch(state.id === note.id && state.account === sender.alias && state.accountId === sender.accountId &&
    state.accountEmail.toLowerCase() === sender.email, 'receipt-binding');
  report.smtp = state.status;
  report.archiveBeforeCheck = report.archive = state.archive;
  if (!['accepted','unknown','partial'].includes(state.status)) return report;
  if (state.status === 'accepted') requireMatch(state.accepted.length === 1 && singleAddress(state.accepted[0]) === peer.email &&
    !state.rejected.length, 'smtp-envelope');
  requireMatch(state.archiveMode === 'server' && (route === 'qq' ? uuid.test(state.archiveId) : state.archiveId === undefined), 'receipt-marker-or-mode');
  report.markerIssued = route === 'qq';
  report.expectedBodyEnding = bodyEnding(body);
  const wireFile = join(receiptDir,'wire.eml');
  if (existsSync(wireFile)) {
    const bytes = readFileSync(wireFile);
    requireMatch(digest(bytes) === state.wireSha256, 'wire-hash');
    const separator = bytes.indexOf('\r\n\r\n');
    requireMatch(separator >= 0, 'invalid-frozen-mime');
    const head = bytes.toString('latin1',0,separator);
    const markers = [...head.matchAll(/^X-MailAster-Delivery-ID: ([^\r\n]+)$/gim)];
    requireMatch(route === 'qq' ? markers.length === 1 && markers[0][1] === state.archiveId : !markers.length, 'wire-marker');
    report.frozenMarkerRead = route === 'qq';
    if (/^Content-Type: text\/plain; charset=utf-8\r?$/im.test(head) && /^Content-Transfer-Encoding: 8bit\r?$/im.test(head)) {
      const wireBody = bytes.subarray(separator + 4);
      report.frozenBodyExact = wireBody.equals(Buffer.from(body));
      report.frozenBodyEnding = bodyEnding(wireBody.toString('utf8'));
    }
  }
  async function filedCopy() {
    const folders = unpack(await call('list_labels',{account:sender.alias}));
    const sent = folders.values(folders.frame,'FOLDER_ID').filter(n => /^(?:Sent|Sent Messages|Sent Items|已发送|已发邮件|已发送邮件|已發送)$/iu.test(n));
    requireMatch(sent.length === 1, 'sent-folder');
    return copies(call,sender,sent[0],sender,peer,subject,body,note.created);
  }
  const deadline = Date.now() + waitMs;
  let received, filed;
  const unavailable = () => ({ verified:false, error:'lookup-unavailable' });
  do {
    received = await copies(call,peer,'INBOX',sender,peer,subject,body,note.created).catch(unavailable);
    filed = await filedCopy().catch(unavailable);
    if ((received.count || received.error) && (filed.count || filed.error) || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve,Math.min(5000,deadline-Date.now())));
  } while (true);
  const redactCopy = ({id, handle, ...fields}) => fields;
  report.received = redactCopy(received);
  report.sentCopy = redactCopy(filed);
  if (filed.identified) report.sentIdMatchesSmtp = filed.id === state.messageId;
  if (received.identified) report.receivedIdMatchesSmtp = received.id === state.messageId;
  if (received.identified && filed.identified) report.storedIdsMatch = received.id === filed.id;
  if (filed.identified && inspectArchive && state.status === 'accepted' && state.archive === 'pending') {
    // Successful repair prunes the frozen MIME. Compare the exact stored header first.
    report.scanResult = 'unavailable';
    try {
      const inspection = await inspectArchive(note.id, filed.handle);
      const result = inspection.scan?.result;
      if (['matched','missing','conflict','incomplete'].includes(result)) report.scanResult = result;
      const candidate = inspection.candidate;
      if (route === 'qq' && inspection.marker === 'frozen' && candidate?.result === 'observed' &&
          candidate.flags === 'active' && candidate.raw?.complete === true &&
          ['same','different','absent','multiple'].includes(candidate.raw.marker)) report.serverMarker = candidate.raw.marker;
    } catch { /* A diagnostic failure does not prevent an independent read-only verification. */ }
  }
  if (filed.identified && state.status === 'accepted' && state.archive === 'pending') {
    // Verification cannot append, send, or remove a draft.
    report.archiveVerificationAttempted = true;
    try {
      await verifyArchive(note.id);
      state = read(status);
      report.archive = state.archive;
    } catch { report.archiveCheck = 'verification-unavailable'; }
  }
  report.passed = !!(state.status === 'accepted' && received.verified && filed.verified && report.storedIdsMatch && report.archive === 'done');
  // Filing and byte-exact body preservation are separate acceptance results.
  report.filingPassed = !!(state.status === 'accepted' && received.identified && filed.identified &&
    report.storedIdsMatch && report.archive === 'done');
  return report;
}

function main() {
  const [mode,route='qq',...other] = process.argv.slice(2);
  requireMatch(['--run','--verify'].includes(mode) && ['qq','fudan'].includes(route) && !other.length, 'invalid-arguments');
  const suite = join(homedir(),'.mailaster-acceptance',version);
  const command = realpathSync(process.env.MAILASTER_BIN || join(suite,'install/bin/mailaster'));
  const configDir = process.env.MAILASTER_CONFIG_DIR || join(suite,'accounts');
  const installedVersion = read(join(dirname(dirname(command)),'package.json')).version;
  let hashes = releases.get(installedVersion);
  if (!hashes && mode === '--verify' && process.env.MAILASTER_VERIFICATION_PACKAGE) {
    const archive = readFileSync(process.env.MAILASTER_VERIFICATION_PACKAGE);
    requireMatch(digest(archive) === process.env.MAILASTER_VERIFICATION_SHA256, 'unexpected-package');
    hashes = ['package/dist/mailaster','package/dist/mailaster-worker.cjs'].map(entry => {
      const member = spawnSync('/usr/bin/tar',['-xzOf','-',entry],{input:archive,maxBuffer:64*1024*1024});
      requireMatch(member.status === 0,'invalid-package');
      return digest(member.stdout);
    });
  }
  requireMatch(hashes && digest(readFileSync(command)) === hashes[0] &&
    digest(readFileSync(join(dirname(command),'mailaster-worker.cjs'))) === hashes[1], 'unexpected-release');
  const env = { ...process.env, MAILASTER_CONFIG_DIR:configDir, MAILASTER_NODE:process.env.MAILASTER_NODE || process.execPath,
    MAILASTER_LOG_DIR:process.env.MAILASTER_LOG_DIR || join(suite,'logs') };
  function native(args,input) {
    return spawnSync(command,args,{env,input,encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024,stdio:['pipe','pipe','pipe']});
  }
  return verifyQqArchive({configDir,route,run:mode==='--run',call:async (name,args) => {
    const reply = native(['tool',name],JSON.stringify(args));
    requireMatch(!reply.error && reply.status === 0,'tool-failed-'+name);
    const data = JSON.parse(reply.stdout);
    requireMatch(!data.isError && data.content?.length === 1 && data.content[0].type === 'text','tool-result-'+name);
    return data.content[0].text;
  },inspectArchive:installedVersion === version ? undefined : async (id, handle) => {
    const v = native(['archive-check',id,'--candidate-stdin'],handle+'\n');
    requireMatch(!v.error && [0,1].includes(v.status),'inspection-unavailable');
    return JSON.parse(v.stdout);
  },verifyArchive:async id => {
    const v = native(['repair',id,'verify-archive'],'');
    requireMatch(!v.error && [0,1].includes(v.status) && v.stdout.startsWith('Request ' + id + '. SMTP ') &&
      /Sent archive: (pending|done)\./.test(v.stdout),'verify-archive-unavailable');
  }});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const report = await main();
    console.log(JSON.stringify(report));
    if (!report.passed) process.exitCode=1;
  } catch (err) {
    const reason = /^[a-z][a-z0-9-]+$/.test(err.message) ? err.message : 'local-check-failed';
    console.log(JSON.stringify({passed:false, stage:reason}));
    process.exitCode=1;
  }
}
