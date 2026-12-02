// Migrate existing ACLs and reconcile two previously accepted requests. No compose or submit path.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [bin, config, archive, expected, results, option, ...rest] = process.argv.slice(2);
assert([bin,config,archive,results].every(v => v && isAbsolute(v)) && /^[0-9a-f]{64}$/.test(expected) &&
  (!option || option === '--authorize') && !rest.length,'Expected installed binary, account directory, archive, SHA-256 and result directory.');
if (option) assert(process.stdin.isTTY && process.stdout.isTTY,'请在自己的终端运行迁移。');
process.umask(0o077);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = readFileSync(archive);
assert.equal(sha(bytes),expected,'安装包摘要有变动。');
const executable = realpathSync(bin);
const dist = dirname(executable);
const manifest=JSON.parse(execFileSync('/usr/bin/tar',['-xzOf','-','package/package.json'],{input:bytes}));
const signing=manifest.mailasterBuild?.signing;
assert(manifest.name==='mailaster' && manifest.bin?.mailaster==='dist/mailaster' && signing?.workerVerification==='local-publisher' &&
  signing.identifier==='io.github.lc13-jdi.mailaster' && signing.launcherSha256===sha(readFileSync(executable)),'需要已核对的本机固定启动器。');
assert.equal(executable,join(dist,'mailaster'),'需要已安装的 MailAster 原生程序。');
for (const name of ['mailaster','mailaster-worker.cjs','mailaster-worker.sig']) {
  const wanted = execFileSync('/usr/bin/tar',['-xzOf','-','package/dist/'+name],{input:bytes,maxBuffer:64*1024*1024});
  assert.deepEqual(sha(readFileSync(join(dist,name))),sha(wanted),'安装文件与核对过的版本不符。');
}
const env = {...process.env,MAILASTER_NODE:process.execPath,MAILASTER_CONFIG_DIR:config,
  MAILASTER_BIN:executable,MAILASTER_VERIFICATION_PACKAGE:archive,MAILASTER_VERIFICATION_SHA256:expected};
const aliases = ['accept-qq','accept-fudan','accept-163'];
// Validate both original receipts locally before offering any Keychain prompt.
// The underlying resume tool may also recognise pending requests. This entry
// is exclusively for the original, already accepted deliveries.
const read = path => {
  const st=lstatSync(path);
  assert(st.isFile() && st.uid===process.getuid(),'需要当前用户自己的原记录。');
  return JSON.parse(readFileSync(path,'utf8'));
};
function verifyOriginalReceipts() {
  const accounts=read(join(config,'accounts.json')).accounts;
  const policy=read(join(config,'internal-sending.json'));
  assert(policy.version===1 && Array.isArray(policy.members) && policy.members.length===3,'需要原三账号授权。');
  for (const alias of aliases) {
    const binding=accounts[alias];
    assert(binding?.provider==='imap' && !binding.unlinking && binding.preset===alias.slice(7) && binding.accountId &&
      policy.members.some(m=>m.alias===alias && m.preset===binding.preset && m.accountId===binding.accountId && m.email===binding.email.toLowerCase()),
      '原三账号身份不符。');
  }
  for (const [route,sender,peer] of [['qq-fudan','accept-qq','accept-fudan'],['fudan-qq','accept-fudan','accept-qq']]) {
    const journal=read(join(config,'acceptance-'+route+'-archive.json'));
    const group=aliases.map(alias=>policy.members.find(m=>m.alias===alias));
    assert(journal.scope===sha(JSON.stringify(group)) && /^[0-9a-f]{8}$/.test(journal.id),'缺少原路线的固定回执。');
    const receipt=read(join(config,'submissions',journal.id,'status.json'));
    assert(receipt.id===journal.id && receipt.status==='accepted' && receipt.account===sender &&
      receipt.accountId===accounts[sender].accountId && receipt.accountEmail.toLowerCase()===accounts[sender].email.toLowerCase() &&
      receipt.accepted.length===1 && receipt.accepted[0].toLowerCase()===accounts[peer].email.toLowerCase() &&
      receipt.rejected.length===0 && receipt.archiveMode==='server','原投递回执与账号或收件人不符。');
  }
}
try { verifyOriginalReceipts(); } catch { throw Error('需要本轮三家绑定和两份与账号相符的原始 SMTP 接受回执。'); }
const status = {packageSha256:expected,access:{},routes:{}};
const probe = alias => spawnSync(executable,['account','authorize-upgrade',alias,'--check-only'],{env,timeout:20000,encoding:'utf8'}).status === 0;
for (const alias of aliases) {
  let ok = probe(alias);
  if (!ok && option) {
    console.log('允许新版使用已有绑定 '+alias+'。请在系统窗口选择“始终允许”。');
    const answer = spawnSync(executable,['account','authorize-upgrade',alias],{env,stdio:'inherit'});
    if (answer.status === 0) ok = probe(alias);
  }
  status.access[alias] = ok;
  console.log(alias+' '+(ok ? '已能静默访问' : '尚未获得持续访问权限'));
}
const checker = fileURLToPath(new URL('../tests/integration/real-qq-archive.mjs',import.meta.url));
if (status.access['accept-qq'] && status.access['accept-fudan']) {
  for (const route of ['qq','fudan']) {
    const check = spawnSync(process.execPath,[checker,'--verify',route],{env,encoding:'utf8',timeout:360000});
    let detail;
    try { detail = JSON.parse(check.stdout); } catch { detail = {stage:'verification-unavailable'}; }
    delete detail.request;
    status.routes[route] = detail;
    console.log(route+' '+(detail.filingPassed ? '已核对原归档回执' : '原归档回执仍待核对'));
  }
}
status.completedAt = new Date().toISOString();
mkdirSync(results,{recursive:true,mode:0o700});
assert(lstatSync(results).isDirectory() && lstatSync(results).uid === process.getuid(),'需要本人拥有的结果目录。');
const dest = join(results,'原信归档核验.json');
const temp = dest+'.'+randomUUID();
try {
  writeFileSync(temp,JSON.stringify(status,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
  renameSync(temp,dest);
} finally { rmSync(temp,{force:true}); }
console.log('结果已保存到 '+dest);
if (!Object.values(status.access).every(Boolean) || !['qq','fudan'].every(r=>status.routes[r]?.filingPassed)) process.exitCode=1;
