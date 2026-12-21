// Historical evidence reader. Only isolated fixtures can exercise write stages.
// Synthetic example: {"parentId":"0123abcd","senderPreset":"fudan","marker":"LOCAL-TEST-ONE","journal":"local-case.json"}.
// The journal pins every writing step; an uncertain edit or submission is never repeated.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import libmime from 'libmime';
import { strictAddress, ensureReplyPrefix } from '../../dist/providers/headers.js';
import { decodeImapId } from '../../dist/providers/imap-id.js';
import { unpack, withClient } from './real-read-status.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const normalizedBody = text => text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
const header = text => text.trim().replace(/\s+/g, ' ');
const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const requireMatch = value => { if (!value) throw new Error('Verification failed'); };
const instant = ms => new Date(ms).toISOString();
const mimeId = /^<[^<>\s]+@[^<>\s]+>$/;
function parseWire(raw) {
  // Python's standard email parser decodes folded headers and MIME transfer encodings.
  // Both the input and output are private pipes. No address, header or body is logged.
  const script = [
    'import email.policy,email.utils,json,sys',
    'from email.parser import BytesParser',
    'm=BytesParser(policy=email.policy.default).parsebytes(sys.stdin.buffer.read())',
    'def addresses(k): return [v for _,v in email.utils.getaddresses(m.get_all(k,[]))]',
    'for k in ["Subject","From","To","Date","Message-ID","In-Reply-To","References","Cc","Bcc"]: assert len(m.get_all(k,[]))<=1',
    'p=m.get_body(preferencelist=("plain",))',
    'raw_parent=next((v for k,v in m.raw_items() if k.lower()=="in-reply-to"),"")',
    'print(json.dumps(dict(subject=str(m["Subject"]),sender=addresses("From"),to=addresses("To"),cc=addresses("Cc"),bcc=addresses("Bcc"),',
    ' date=email.utils.parsedate_to_datetime(str(m["Date"])).isoformat(),id=str(m["Message-ID"]),parent=str(m.get("In-Reply-To","")),',
    ' refs=str(m.get("References","")),rawParent=raw_parent,body=p.get_content(),files=[x.get_filename() for x in m.iter_attachments()])))',
  ].join('\n');
  return JSON.parse(execFileSync('python3', ['-c', script], { input: raw, encoding: 'utf8', stdio: ['pipe','pipe','pipe'] }));
}

function loadParent(baselineDir, parentId) {
  requireMatch(/^[a-f0-9]{8}$/.test(parentId));
  const dir = join(baselineDir, 'submissions', parentId);
  const state = json(join(dir, 'status.json'));
  const raw = readFileSync(join(dir, 'wire.eml'));
  requireMatch(state.id === parentId && state.status === 'accepted' && state.rejected.length === 0 && state.accepted.length === 1 &&
    state.wireSha256 === digest(raw));
  const mail = parseWire(raw);
  const previous = json(join(baselineDir, 'accounts.json')).accounts[state.account];
  requireMatch(previous?.accountId === state.accountId && previous.preset === 'qq' && strictAddress(previous.email) === strictAddress(state.accountEmail));
  requireMatch(mimeId.test(mail.id) && mail.id === state.messageId && /MailAster/i.test(mail.subject) &&
    mail.sender.length === 1 && mail.to.length === 1 && !mail.cc.length && !mail.bcc.length &&
    strictAddress(mail.sender[0]) === strictAddress(state.accountEmail) && strictAddress(mail.to[0]) === strictAddress(state.accepted[0]));
  return mail;
}

async function findMessages(connect, account, owner, folder, sender, subject, since, before) {
  return withClient(connect, async call => {
    const hits = [];
    const visited = new Set();
    let cursor;
    do {
      const result = unpack(await call('search_emails', { account, folder, sender, subject, since, before, max_results: 100, ...(cursor ? { cursor } : {}) }));
      for (const row of result.frame.split(/(?=^\*\*imap-[\w-]+\*\* \|)/m)) {
        const id = /^\*\*(imap-[\w-]+)\*\* \|/.exec(row)?.[1];
        if (!id || result.field(row, 'SUBJECT') !== subject) continue;
        requireMatch(strictAddress(result.field(row, 'FROM')) === sender);
        const scoped = decodeImapId(id, owner, false), date = Date.parse(result.field(row,'RECEIVED_AT'));
        requireMatch(scoped.folder === folder && date >= Date.parse(since) && date < Date.parse(before) && !hits.includes(id));
        hits.push(id);
      }
      const cursors = [...result.frame.matchAll(/^Next cursor: ([\w.-]+)$/gm)];
      requireMatch(cursors.length === 1 && !visited.has(cursors[0][1]));
      cursor = cursors[0][1]; visited.add(cursor);
    } while (cursor !== 'none');
    return hits;
  });
}

async function readMessage(connect, account, handle) {
  return withClient(connect, async call => {
    const v = unpack(await call('read_email', { account, message_id: handle }));
    const required = name => v.field(v.frame, name);
    const opt = name => { const a = v.values(v.frame, name); requireMatch(a.length <= 1); return a[0] ?? ''; };
    const rawParent = opt('IN_REPLY_TO');
    const encoded = /^(?:=\?[^?\s]+\?[bq]\?[^?\s]+\?=(?:[ \t]+|$))+$/i.test(rawParent);
    const parent = encoded ? libmime.decodeWords(rawParent).trim() : rawParent;
    if (encoded) requireMatch(mimeId.test(parent));
    return { subject: required('SUBJECT'), body: normalizedBody(required('EMAIL_CONTENT')), from: strictAddress(required('FROM_ADDRESSES')),
      to: strictAddress(required('TO')), cc: opt('CC'), bcc: opt('BCC'), replyTo: opt('REPLY_TO'), files: v.values(v.frame,'FILENAME'),
      id: required('MESSAGE_ID'), parent, parentEncoded:encoded, refs: header(opt('REFERENCES')) };
  });
}

async function roleFolder(connect, account, pattern) {
  return withClient(connect, async call => {
    const v = unpack(await call('list_labels', { account }));
    const folders = v.values(v.frame, 'FOLDER').filter(x => pattern.test(x));
    requireMatch(folders.length === 1); return folders[0];
  });
}

function storeJournal(path, note, create = false) {
  if (create) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(note), { flag:'wx', mode:0o600, flush:true });
  } else {
    const tmp = path + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(note), { flag:'wx', mode:0o600, flush:true });
      renameSync(tmp,path);
    } finally { rmSync(tmp,{ force:true }); }
  }
}

function readJournal(path) {
  const stat = lstatSync(path);
  requireMatch(stat.isFile() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid());
  return json(path);
}

export async function verifyEditedReply({ connect, configDir, baselineDir = configDir, parentId, sender, peer, marker, journalPath, waitMs = 45_000, preflight = false, checkPair }) {
  let stage = 'receipt-and-policy', note, reused = false, ownsLock = false;
  try {
    requireMatch(/^[A-Z0-9-]{5,80}$/.test(marker) && sender !== peer);
    const original = loadParent(baselineDir,parentId);
    const accounts = json(join(configDir,'accounts.json')).accounts, me = accounts[sender], other = accounts[peer];
    const from = strictAddress(me.email), to = strictAddress(other.email);
    requireMatch(me.provider === 'imap' && ['fudan','163'].includes(me.preset) && other.provider === 'imap' && other.preset === 'qq' &&
      from && to && from === strictAddress(original.to[0]) && to === strictAddress(original.sender[0]) && from !== to);
    const policy = json(join(configDir,'internal-sending.json'));
    requireMatch(policy.version === 1 && policy.members.length === 3 && new Set(policy.members.map(x => x.preset)).size === 3 &&
      policy.members.every(m => ['qq','fudan','163'].includes(m.preset) && accounts[m.alias]?.accountId === m.accountId &&
        accounts[m.alias]?.preset === m.preset && strictAddress(accounts[m.alias].email) === m.email && !accounts[m.alias].unlinking) &&
      [sender,peer].every(a => policy.members.some(m => m.alias === a)));
    const scope = digest(JSON.stringify([parentId,marker,me.accountId,other.accountId]));
    if (existsSync(journalPath)) {
      note = readJournal(journalPath); reused = true;
      requireMatch(note.version === 1 && note.scope === scope);
    }
    const subject = ensureReplyPrefix(original.subject);
    const site = me.preset === 'fudan' ? '复旦' : '网易 163';
    const firstBody = '本次只核对' + site + '回复已存草稿的初稿，验收编号为 ' + marker + '。';
    const finalBody = '已核对最终版本，本次仅用于验证' + site + '修改已存回复草稿后发回原 QQ 邮箱，验收编号为 ' + marker + '。';
    const start = Date.parse(original.date);
    stage = 'locate-original-inbox';
    const sources = await findMessages(connect,sender,me.accountId,'INBOX',to,original.subject,instant(start-900_000),instant(start+900_000));
    stage = 'original-match-count-' + sources.length;
    requireMatch(sources.length === 1);
    stage = 'read-matched-parent';
    const source = await readMessage(connect,sender,sources[0]);
    stage = 'check-original-addresses';
    requireMatch(source.from === to && source.to === from && !source.cc && !source.bcc && (!source.replyTo || strictAddress(source.replyTo) === to));
    stage = 'check-original-subject-body-files';
    requireMatch(source.body === normalizedBody(original.body) && sameList(source.files,original.files) && source.subject === original.subject);
    const threadProof = { validReceivedId:mimeId.test(source.id), sameMessageId:source.id===original.id,
      receivedParentPresent:!!source.parent, wireParentPresent:!!original.parent, sameInReplyTo:source.parent===original.parent,
      receivedReferences:source.refs.match(/<[^<>\s]+>/g)?.length??0, wireReferences:original.refs.match(/<[^<>\s]+>/g)?.length??0,
      sameReferences:source.refs===header(original.refs) };
    if (!threadProof.validReceivedId || !threadProof.sameReferences) {
      return {passed:false,stage:'check-original-thread',reused,threadProof};
    }
    if (!threadProof.sameMessageId || !threadProof.sameInReplyTo) {
      // QQ can replace the wire Message-ID and omit the envelope In-Reply-To.
      // Require the original ancestor and the same stored Message-ID on both ends.
      stage = 'verify-stored-parent-ancestor';
      requireMatch(original.parent ? (threadProof.sameInReplyTo || !source.parent) && mimeId.test(original.parent) &&
        source.refs.split(/\s+/).includes(original.parent) : !source.parent && !source.refs);
      stage = 'verify-stored-parent-in-qq-sent';
      const sent = await roleFolder(connect,peer,/^(?:sent(?: mail| items| messages)?|已发送(?:邮件|箱)?|已发邮件|发件箱)$/i);
      const copies = await findMessages(connect,peer,other.accountId,sent,to,original.subject,instant(start-900_000),instant(start+900_000));
      requireMatch(copies.length === 1);
      const copy = await readMessage(connect,peer,copies[0]);
      requireMatch(copy.id === source.id && copy.refs === source.refs && copy.from === to && copy.to === from &&
        copy.subject === source.subject && copy.body === source.body && sameList(copy.files,source.files) && !copy.cc && !copy.bcc);
    }
    const refs = header(source.refs + ' ' + source.id);
    const historyMatches = (text, intro) => {
      if (me.preset !== "fudan") return text.startsWith(intro+"\n\n\n---------- 原邮件") && text.includes("> "+source.body.trimEnd());
      return text.startsWith(intro+"\n") && /^\n{1,3}------------------ Original ------------------\nFrom: /.test(text.slice(intro.length)) &&
        text.includes("\nSubject: "+original.subject+"\n") && text.endsWith("\n"+source.body.trimEnd());
    };
    const verified = (msg, body) => msg.from === from && msg.to === to && !msg.cc && !msg.bcc && !msg.files.length &&
      (!msg.replyTo || strictAddress(msg.replyTo) === from) && msg.subject === subject && historyMatches(msg.body,body) &&
      (!msg.parent || msg.parent === source.id) && msg.refs === refs && mimeId.test(msg.id);
    const since = instant(start - 900_000);
    stage = 'identify-draft-folder';
    const folder = await roleFolder(connect,sender,/^(?:drafts?|草稿箱?)$/i);
    const candidates = (account,box) => findMessages(connect,account,accounts[account].accountId,box,from,subject,since,instant(Date.now()+900_000));
    async function matchingBodies(account, box) {
      const hits = [];
      for (const id of await candidates(account,box)) {
        const message = await readMessage(connect,account,id);
        if (message.body.includes(marker)) hits.push({ id, message });
      }
      return hits;
    }
    const change = (...args) => withClient(connect, call => call(...args), (name, message) => {
      const known = [
        ['expected active version was missing', 'missing-expected-version'],
        ['extra active version was present', 'extra-active-version'],
        ['Replacement draft could not be verified', 'replacement-bytes-unverified'],
        ['mailbox view changed', 'mailbox-changed'],
        ['requires independent review', 'independent-review-required'],
      ];
      const failure = known.find(([fragment]) => message.includes(fragment));
      if (note) {
        note.toolFailure = { name, category: failure?.[1] ?? 'unspecified-tool-error' };
        storeJournal(journalPath, note);
      }
    });
    let captured;
    const resumeFirst = reused && note.step === 'creating' && !!note.first && !note.final && !note.id;
    if (reused && !note.id && note.first && (preflight || !resumeFirst)) {
      if (note.step === 'editing') {
        stage='locate-uncertain-edit-read-only';
        const survivors=await matchingBodies(sender,folder);
        const initial=survivors.filter(v=>verified(v.message,firstBody));
        const final=survivors.filter(v=>verified(v.message,finalBody));
        const proof={total:survivors.length,initial:initial.length,final:final.length,
          initialIsRecorded:initial.length===1&&initial[0].id===note.first.replace(/^draft-/,'imap-')};
        if (proof.initialIsRecorded && final.length===1 && checkPair) {
          const report=await checkPair(sender,note.first,final[0].id.replace(/^imap-/,'draft-'));
          const shape=r=>({stable:r.stable,rootMarker:r.rootMarker,lineEndings:r.lineEndings,trailingLineBreaks:r.trailingLineBreaks});
          proof.sameRoot=report.sameRoot;proof.older=shape(report.older);proof.newer=shape(report.newer);
        }
        return {passed:false,stage,reused,proof};
      }
      const current = await readMessage(connect,sender,note.final??note.first);
      const body = note.final?finalBody:firstBody;
      return {passed:false,stage:'read-only-existing-'+note.step,reused,proof:{
        scoped:decodeImapId(note.final??note.first,me.accountId,false).folder===folder,
        sender:current.from===from,recipient:current.to===to,extraRecipients:!!(current.cc||current.bcc),
        replyToOwnOrAbsent:!current.replyTo||strictAddress(current.replyTo)===from,
        attachments:current.files.length,subject:current.subject===subject,body:current.body===body,
        ownIdValid:mimeId.test(current.id),parentPresent:!!current.parent,parentExact:current.parent===source.id,
        parentDecoded:current.parentEncoded,
        referencesCount:current.refs.match(/<[^<>\s]+>/g)?.length??0,refsExact:current.refs===refs}};
    }
    if (!reused || resumeFirst) {
      stage = 'deduplicate-before-creation';
      const existing = await matchingBodies(sender,folder);
      requireMatch(resumeFirst ? existing.length === 1 && existing[0].id === note.first.replace(/^draft-/,'imap-') : existing.length === 0);
      requireMatch(!(await matchingBodies(peer,'INBOX')).length);
      if (preflight) return {passed:true,stage:'ready',reused:false};
      mkdirSync(dirname(journalPath), { recursive:true, mode:0o700 });
      writeFileSync(journalPath+'.active', String(process.pid), { flag:'wx', mode:0o600 });
      ownsLock = true;
      if (resumeFirst) {
        const current = readJournal(journalPath);
        requireMatch(current.scope === scope && current.step === 'creating' && current.first === note.first && !current.final && !current.id);
      } else {
        note = { version:1, scope, started:Date.now(), step:'creating' };
        storeJournal(journalPath,note,true);
        stage = 'create-threaded-draft';
        const saved = await change('reply_email',{ account:sender, message_id:sources[0], reply_all:false, save_as_draft:true, body:firstBody+'\r\n' });
        note.first = /Draft ID: (draft-[\w-]+)\b/.exec(saved)?.[1];
        requireMatch(note.first);
        storeJournal(journalPath, note);
      }
      const first = note.first;
      stage = 'read-initial-draft';
      const root = decodeImapId(first,me.accountId,false);
      requireMatch(root.folder === folder && root.uidValidity && verified(await readMessage(connect,sender,first),firstBody));
      stage = 'edit-new-root';
      note.step='editing'; storeJournal(journalPath,note);
      const edited = await change('update_draft',{ account:sender, draft_id:first, to:[to], subject, body:finalBody+'\r\n' });
      const final = /Draft ID: (draft-[\w-]+)\b/.exec(edited)?.[1];
      requireMatch(final);
      note.final = final;
      storeJournal(journalPath, note);
      const next = decodeImapId(final,me.accountId,false);
      requireMatch(next.folder === root.folder && next.uidValidity === root.uidValidity && next.uid > root.uid);
      stage='reconnect-and-verify-final-draft';
      requireMatch(verified(await readMessage(connect,sender,final),finalBody));
      stage='verify-replaced-uid';
      const remaining = await candidates(sender,folder);
      requireMatch(!remaining.includes(first.replace(/^draft-/,'imap-')) && remaining.includes(final.replace(/^draft-/,'imap-')));
      note.step='queueing'; storeJournal(journalPath,note);
      stage='freeze-final-version';
      const queue = await change('send_draft',{ account:sender, draft_id:final, confirm_new_recipient:true });
      const id = /Pending id: ([a-f0-9]{8})\b/.exec(queue)?.[1];
      requireMatch(id);
      note.id = id;
      storeJournal(journalPath, note);
      requireMatch(queue.includes('nothing was sent'));
      const frozen = json(join(configDir,'pending',id+'.json'));
      requireMatch(frozen.id === id && frozen.account === sender && frozen.accountId === me.accountId && strictAddress(frozen.accountEmail) === from &&
        frozen.tool === 'send_draft' && frozen.action.kind === 'sendDraft' && frozen.action.draftId === final && /^[a-f0-9]{64}$/.test(frozen.action.fingerprint) &&
        frozen.to.length === 1 && strictAddress(frozen.to[0]) === to && strictAddress(frozen.from) === from && !frozen.cc.length && !frozen.bcc.length &&
        !frozen.attachments.length && !frozen.html && frozen.subject === subject && normalizedBody(frozen.body) === finalBody);
      note.step='submitting'; note.fingerprint=frozen.action.fingerprint; storeJournal(journalPath,note);
      stage='verify-server-archive-mode';
      const currentBinding=json(join(configDir,'accounts.json')).accounts[sender];
      requireMatch(currentBinding.accountId===me.accountId && currentBinding.sentArchive==='server');
      stage='submit-same-pending-id';
      const wirePath=join(configDir,'submissions',id,'wire.eml');
      const capture=()=>{ try { captured=readFileSync(wirePath); } catch {} };
      // Completed server filing can prune the wire; keep a read-only in-memory copy while SMTP is in progress.
      const timer=setInterval(capture,20);
      try { await change('fixture_review',{account:sender,pending_id:id}); }
      catch { /* The receipt determines whether SMTP accepted, rejected, or remains unknown. */ }
      finally { clearInterval(timer); capture(); }
    }
    stage='recover-same-request';
    if (!note.id) return {passed:false,stage:'previous-'+note.step+'-needs-readonly-reconciliation',reused};
    requireMatch(/^[a-f0-9]{8}$/.test(note.id));
    const dir=join(configDir,'submissions',note.id);
    if (!existsSync(join(dir,'status.json'))) return {passed:false,stage:'same-request-not-confirmed',pendingId:note.id,reused};
    const receipt=json(join(dir,'status.json'));
    stage='verify-smtp-receipt';
    requireMatch(receipt.id===note.id && receipt.account===sender && receipt.accountId===me.accountId && strictAddress(receipt.accountEmail)===from &&
      receipt.draftId===note.final && receipt.fingerprint===note.fingerprint && /^[a-f0-9]{64}$/.test(receipt.wireSha256));
    if(receipt.status!=='accepted') return {passed:false,stage:'smtp-'+(['unknown','partial','rejected','not-submitted','cancelled'].includes(receipt.status)?receipt.status:'unverified'),pendingId:note.id,reused};
    requireMatch(receipt.accepted.length===1 && strictAddress(receipt.accepted[0])===to && receipt.rejected.length===0 && mimeId.test(receipt.messageId));
    stage='verify-final-wire';
    if(existsSync(join(dir,'wire.eml'))) captured=readFileSync(join(dir,'wire.eml'));
    if(captured && digest(captured)===receipt.wireSha256) {
      const wire=parseWire(captured);
      requireMatch(wire.id===receipt.messageId && wire.parent===source.id && header(wire.rawParent)===source.id && header(wire.refs)===refs && wire.subject===subject &&
        historyMatches(normalizedBody(wire.body),finalBody) && wire.sender.length===1 && strictAddress(wire.sender[0])===from && wire.to.length===1 &&
        strictAddress(wire.to[0])===to && !wire.cc.length && !wire.bcc.length && !wire.files.length);
      if (note.wireVerified!==receipt.wireSha256 || note.step!=='delivered') {
        note.wireVerified=receipt.wireSha256; note.step='delivered'; storeJournal(journalPath,note);
      }
    }
    requireMatch(note.wireVerified===receipt.wireSha256);
    stage='read-back-qq-inbox';
    const end=Date.now()+waitMs;
    let delivered, recentCandidates = 0;
    do {
      const ids = await candidates(peer,'INBOX');
      recentCandidates = ids.length;
      const matches = [];
      for (const id of ids) {
        const message = await readMessage(connect,peer,id);
        if (message.body.includes(marker)) matches.push({id,message});
      }
      if(matches.length){requireMatch(matches.length===1); delivered=matches[0].message;break;}
      if(Date.now()<end) await delay(Math.min(1500,Math.max(0,end-Date.now())));
    } while(Date.now()<end);
    if (!delivered || !verified(delivered,finalBody)) {
      return {passed:false,stage:delivered?'qq-copy-fields':'qq-inbox-not-located',pendingId:note.id,reused,
        received:!!delivered,exactSubjectCandidates:recentCandidates,archive:receipt.archive,cleanup:receipt.cleanup,
        ...(delivered?{matches:{from:delivered.from===from,to:delivered.to===to,threadParent:!delivered.parent||delivered.parent===source.id,
          references:delivered.refs===refs,body:delivered.body===finalBody,files:delivered.files.length,ownId:mimeId.test(delivered.id)}}:{})};
    }
    stage='check-draft-cleanup';
    const drafts=await candidates(sender,folder);
    const missing=[note.first,note.final].every(id=>!drafts.includes(id.replace(/^draft-/,'imap-')));
    return {passed:receipt.cleanup==='done' && missing,stage:'completed',pendingId:note.id,received:true,
      receivedIdMatchesWire:delivered.id===receipt.messageId,receivedInReplyTo:delivered.parentEncoded?'matched-decoded':delivered.parent?'matched':'not-reported',
      receivedReferences:'matched',wireThread:'matched',archive:receipt.archive,cleanup:receipt.cleanup,reused};
  } catch { return {passed:false,stage,...(note?.id?{pendingId:note.id}:{}),reused}; }
  finally { if(ownsLock) rmSync(journalPath+'.active',{force:true}); }
}

async function main() {
  requireMatch([3,4].includes(process.argv.length) && process.argv[2]==='--preflight');
  const input=JSON.parse(readFileSync(process.argv[3]??0,'utf8'));
  const {parentId,senderPreset,marker,journal}=input;
  requireMatch(/^[a-f0-9]{8}$/.test(parentId) && ['fudan','163'].includes(senderPreset) &&
    /^[A-Z0-9-]{5,80}$/.test(marker) && /^[a-zA-Z0-9_-]{1,80}\.json$/.test(journal));
  const version='0.1.0-dev.5';
  const acceptance=join(homedir(),'.mailaster-acceptance',version);
  const command=join(acceptance,'install','bin','mailaster');
  const pkg=new URL('../../artifacts/mailaster-'+version+'.tgz',import.meta.url);
  requireMatch(digest(readFileSync(pkg))==='e47a30a05e348ae309204f2a83a454a9223b27b7335cd17271333ad3fc5f66be');
  const native=realpathSync(command);
  for(const [name,path] of [['mailaster',native],['mailaster-worker.cjs',join(dirname(native),'mailaster-worker.cjs')]]) {
    const content=execFileSync('tar',['-xOzf',fileURLToPath(pkg),'package/dist/'+name],{maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']});
    requireMatch(digest(content)===digest(readFileSync(path)));
  }
  execFileSync('/usr/bin/codesign',['--verify','--strict',native],{stdio:'ignore'});
  const baselineDir=process.env.MAILASTER_BASELINE_DIR??join(homedir(),'.mailaster');
  const configDir=process.env.MAILASTER_CONFIG_DIR??join(acceptance,'accounts');
  const original=loadParent(baselineDir,parentId);
  const accounts=Object.entries(json(join(configDir,'accounts.json')).accounts);
  const match=(preset,email)=>{const a=accounts.filter(([,v])=>v.preset===preset && strictAddress(v.email)===strictAddress(email));requireMatch(a.length===1); return a[0][0];};
  const options={connect:async()=>{
    const client=new Client({name:'local-reply-draft-acceptance',version:'1'});
    const transport=new StdioClientTransport({command,env:{MAILASTER_NODE:process.env.MAILASTER_NODE??process.execPath,
      MAILASTER_CONFIG_DIR:configDir,MAILASTER_LOG_DIR:join(acceptance,'logs'),MAILASTER_DOWNLOAD_DIR:join(acceptance,'downloads')},stderr:'ignore'});
    try {await client.connect(transport);return client;} catch(er){await transport.close();throw er;}
  },checkPair:async(account,older,newer)=>JSON.parse(execFileSync(command,['draft-check',account,older,newer],
    {encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,MAILASTER_NODE:process.env.MAILASTER_NODE??process.execPath,MAILASTER_CONFIG_DIR:configDir}})),
  baselineDir,configDir,parentId,sender:match(senderPreset,original.to[0]),peer:match('qq',original.sender[0]),
  marker,journalPath:join(acceptance,'results',journal),preflight:process.argv[2]==='--preflight'};
  const result=await verifyEditedReply(options);
  console.log(JSON.stringify(result));if(!result.passed) process.exitCode=1;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(()=>{console.log('{"passed":false,"stage":"input-or-fixed-installation"}');process.exitCode=1;});
}
