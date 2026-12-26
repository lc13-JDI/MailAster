// Build an offline macOS package with the same Keychain client across worker releases.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPolicy, verifyPublisherHost } from './publisher-worker.mjs';

const [action, ...rest] = process.argv.slice(2);
assert(process.platform === 'darwin' && ['enroll','sign','reuse'].includes(action) && !rest.length,
  'Usage on macOS: node scripts/build-local-release.mjs enroll|sign|reuse');
process.umask(0o077);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = JSON.parse(readFileSync(join(root,'package.json'))).version;
assert.match(version, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/);
const state = join(homedir(), '.local/share/mailaster-publisher');
const output = join(root, 'artifacts/local-publisher');
const issuer = join(state,'publisher');
const issuerPin = join(state,'publisher.sha256');
// The original Keychain client rejects the fourth preset. Preserve its pins for dev.12.
const host = join(state,'mailaster-host-v2');
const pin = join(state,'host-v2.sha256');
const sha = data => createHash('sha256').update(data).digest('hex');
const run = (command, args, opts = {}) => execFileSync(command, args, {cwd:root, stdio:'inherit', ...opts});
const pack = (...args) => [join(root,'scripts/pack-local.mjs'),...args];
function privateDir(dir) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  const stat = lstatSync(dir);
  assert(stat.isDirectory() && realpathSync(dir) === dir && stat.uid === process.getuid() && !(stat.mode & 0o077),
    'Use an owner-only local publisher state directory.');
}
// Fully write the file before installing an immutable name. A concurrent run's
// complete, byte-identical entry is also a successful publication.
function pinFile(path, bytes, mode = 0o600) {
  const temp = path+'.'+randomUUID();
  if (!existsSync(path)) {
    try {
      writeFileSync(temp,bytes,{flag:'wx',mode,flush:true});
      try { linkSync(temp,path); } catch (err) { if (err.code!=='EEXIST') throw err; }
    } finally { rmSync(temp,{force:true}); }
  }
  assert(lstatSync(path).isFile(),'A publisher record must be a regular file.');
  assert(readFileSync(path).equals(bytes),'Registered publisher state differs.');
}
privateDir(state);
mkdirSync(output,{recursive:true});
const scratch = mkdtempSync(join(output,'临时文件_发布签名_'));
const prepared = join(scratch,'worker.cjs');
function buildRelease() {
  run(process.execPath,pack('--prepare-worker',prepared));
  const worker = readFileSync(prepared);
  const hash = sha(worker);
  const files = join(state,hash);
  const pem = join(files,'public.pem');
  const signature = join(files,'worker.der');
  const masterPublic = join(state,'public.pem');
  const filename = 'mailaster-'+version+'.tgz';
  const published = join(output,filename);
  const saved = existsSync(published) ? readFileSync(published) : undefined;
  // Automation can only reuse signatures under the registered publisher.
  // Stop before invoking the issuer, even when a terminal is available.
  if (action === 'reuse' && (!existsSync(masterPublic) || (!saved && !existsSync(signature)))) {
    console.error('没有可复用的发布签名。请先完成离线测试，再由发布者核对 SHA-256 并签名一次。\n'+hash);
    process.exitCode = 2;
    return;
  }
  privateDir(files);
  const member = (archive,name) => execFileSync('/usr/bin/tar',['-xzOf','-','package/'+name],{input:archive,maxBuffer:64*1024*1024});
  if (saved) {
    assert(member(saved,'dist/mailaster-worker.cjs').equals(worker),'This version already contains a different worker. Increase the version before signing.');
    assert(existsSync(masterPublic),'Recover the registered publisher public key before reusing this package.');
    const existingSignature = member(saved,'dist/mailaster-worker.sig');
    assert(verify('sha256',worker,createPublicKey(readFileSync(masterPublic)),existingSignature),'Existing package signature differs from the registered publisher.');
    pinFile(pem,readFileSync(masterPublic));
    pinFile(signature,existingSignature);
  }

  if (!existsSync(signature) || (!existsSync(pem) && !existsSync(masterPublic))) {
    assert(action !== 'reuse','A saved publisher signature is required.');
    if (!existsSync(issuer) || !existsSync(issuerPin)) {
      assert(existsSync(issuer) || action==='enroll' || existsSync(issuerPin),'The registered local publisher is required.');
      const tempIssuer = join(scratch,'publisher');
      run('/usr/bin/xcrun',['clang','-fobjc-arc','-fblocks','-O2','-framework','Foundation','-framework','Security',
        '-framework','LocalAuthentication',join(root,'native/publisher.m'),'-o',tempIssuer]);
      run('/usr/bin/codesign',['--force','--sign','-','--options','runtime','--identifier','io.github.lc13-jdi.mailaster.publisher',tempIssuer]);
      const compiled=readFileSync(tempIssuer);
      if (existsSync(issuer)) assert(readFileSync(issuer).equals(compiled),'Restore the registered signing tool before continuing.');
      pinFile(issuerPin,Buffer.from(sha(compiled)+'\n'));
      pinFile(issuer,compiled,0o700);
    }
    assert.equal(sha(readFileSync(issuer)),readFileSync(issuerPin,'utf8').trim(),'Registered signing tool digest differs.');
    run('/usr/bin/codesign',['--verify','--strict','-R','=identifier "io.github.lc13-jdi.mailaster.publisher"',issuer]);
    if (action === 'enroll') assert(!existsSync(masterPublic) && !existsSync(pin),'Publisher already enrolled. Run sign in a foreground terminal to resume.');
    const newPem = join(scratch,'worker-public.pem'), newSignature = join(scratch,'worker-signature.der');
    try { run(issuer,[action,prepared,newPem,newSignature]); }
    catch (err) {
      if (action === 'enroll') console.error('If enrollment already created the key, resume with sign in your own terminal.');
      throw err;
    }
    const publicKey=readFileSync(newPem);
    const proof=existsSync(signature)?readFileSync(signature):readFileSync(newSignature);
    assert(verify('sha256',worker,createPublicKey(publicKey),proof),'Publisher signature does not verify.');
    pinFile(masterPublic,publicKey);
    pinFile(pem,publicKey);
    pinFile(signature,proof);
  }
  if (!existsSync(pem)) pinFile(pem,readFileSync(masterPublic));
  const publicKey = readFileSync(pem);
  assert(verify('sha256',worker,createPublicKey(publicKey),readFileSync(signature)),'Publisher signature does not verify.');
  pinFile(masterPublic,publicKey);
  const env = {...process.env,MAILASTER_SIGN_MODE:'local-publisher',MAILASTER_PUBLISHER_PUBLIC_KEY:pem,
    MAILASTER_WORKER_SIGNATURE:signature};
  delete env.MAILASTER_PUBLISHER_HOST;
  delete env.MAILASTER_PUBLISHER_HOST_SHA256;
  const {publisher} = buildPolicy(env);
  const expected = existsSync(pin) ? readFileSync(pin,'utf8').trim() : undefined;
  if (expected!==undefined) assert.match(expected,/^[0-9a-f]{64}$/);
  if (existsSync(host)) {
    const registered = verifyPublisherHost(host,publisher);
    if (expected) assert.equal(registered.launcherSha256,expected,'Registered host hash differs.');
    // Previous versions wrote host before pin. A verified retained package can
    // finish this pairing. Without it, compare with an independent fresh build.
    if (expected) {
      env.MAILASTER_PUBLISHER_HOST = host;
      env.MAILASTER_PUBLISHER_HOST_SHA256 = expected;
    }
  }
  if (!saved) run(process.execPath,pack('--output-dir',scratch),{env});
  const bytes = saved ?? readFileSync(join(scratch,filename));
  assert(member(bytes,'dist/mailaster-worker.cjs').equals(worker));
  assert(member(bytes,'dist/mailaster-worker.sig').equals(readFileSync(signature)));
  const binary = member(bytes,'dist/mailaster');
  const checkedHost=join(scratch,'checked-host');
  writeFileSync(checkedHost,binary,{mode:0o700,flag:'wx'});
  const signatureInfo=verifyPublisherHost(checkedHost,publisher);
  const manifest=JSON.parse(member(bytes,'package.json'));
  assert(manifest.name==='mailaster' && manifest.version===version && manifest.bin?.mailaster==='dist/mailaster' &&
    !manifest.scripts && Object.keys(manifest.bin).length===1 && !manifest.dependencies,'Unexpected package manifest.');
  assert.deepEqual(manifest.mailasterBuild.signing,signatureInfo);
  if (expected) assert.equal(sha(binary),expected,'Restore the registered host from the original package before rebuilding.');
  if (existsSync(host)) assert(readFileSync(host).equals(binary),'Existing host differs from the verified package.');
  // Pin first: a restart can verify an existing package or freshly built host
  // against this independent digest even if it stopped before installing host.
  pinFile(pin,Buffer.from(sha(binary)+'\n'));
  pinFile(host,binary,0o700);
  pinFile(published,bytes);
  console.log('Local package: '+published+'\nSHA-256: '+sha(bytes));
}
try {
  buildRelease();
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
