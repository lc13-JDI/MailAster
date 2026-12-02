import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyNative } from './sign-native.mjs';
import { buildPolicy, verifyWorker, verifyPublisherHost } from './publisher-worker.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
if (process.platform !== 'darwin') throw new Error('Build this candidate on macOS to produce its native launcher.');
const {values} = parseArgs({options:{'output-dir':{type:'string'},'prepare-worker':{type:'string'}}});
const prepare = values['prepare-worker'];
if (prepare && values['output-dir']) throw Error('Choose --prepare-worker <file> or --output-dir <directory>.');
const policy = prepare ? undefined : buildPolicy();
const base = join(root, 'artifacts');
mkdirSync(base, { recursive:true });
// esbuild includes dependency paths relative to dist in its CommonJS wrappers.
// Keep the working directory at a fixed depth for preparation and final packing.
const temporary = mkdtempSync(join(base, '临时文件_本地打包_'));
const stage = join(temporary, 'package');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

function packCandidate() {
  mkdirSync(stage);
  const pkg = readJson(join(root, 'package.json'));
  const lock = readJson(join(root, 'package-lock.json'));
  const registry = readJson(join(root, 'server.json'));
  assert.equal(pkg.private, true);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(registry.name, pkg.mcpName);
  assert.equal(registry.version, pkg.version);
  assert.equal(registry.packages[0].identifier, pkg.name);
  assert.equal(registry.packages[0].version, pkg.version);

  const dist = join(stage, 'dist');
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--project', join(root, 'tsconfig.json'),
    '--outDir', dist], { cwd: root, stdio: 'inherit' });
  const build = join(root,'scripts/build-native.mjs');
  if (prepare) {
    execFileSync(process.execPath,[build,dist,'--worker-only'], {cwd:root,stdio:'inherit'});
    copyFileSync(join(dist,'mailaster-worker.cjs'),resolve(prepare));
    console.log('Prepared worker SHA-256: ' + createHash('sha256').update(readFileSync(resolve(prepare))).digest('hex'));
    return;
  }
  execFileSync(process.execPath, [build, dist], { cwd: root, stdio: 'inherit' });
  const {native,publisher} = policy;
  const signature = publisher ? verifyPublisherHost(join(dist,'mailaster'),publisher) : verifyNative(join(dist,'mailaster'),native);
  if (publisher) verifyWorker(readFileSync(join(dist,'mailaster-worker.cjs')),readFileSync(join(dist,'mailaster-worker.sig')),publisher);

  // The production worker contains its locked runtime dependencies. Package
  // exactly the files that the signed native launcher uses on this platform.
  const files = ['dist/mailaster', 'dist/mailaster-worker.cjs', 'dist/mailaster-worker-notices.txt',
    'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'server.json', 'npm-shrinkwrap.json'];
  if (publisher) files.push('dist/mailaster-worker.sig');
  for (const name of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'server.json']) {
    copyFileSync(join(root, name), join(stage, name));
  }
  const { dependencies, devDependencies, scripts, main, ...metadata } = pkg;
  const manifest = { ...metadata, files, os: ['darwin'], cpu: [process.arch],
    engines: { node: process.versions.node }, mailasterBuild: {
      lockfileSHA256: createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex'),
      signing: signature,
    },
  };
  const { name, version, license, bin, engines, os, cpu } = manifest;
  const runtimeLock = { name, version, lockfileVersion: lock.lockfileVersion, requires: true,
    packages: { '': { name, version, license, bin, engines, os, cpu } } };
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(stage, 'npm-shrinkwrap.json'), JSON.stringify(runtimeLock, null, 2) + '\n');
  const pack = (...args) => JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline',
    '--cache', join(temporary, 'cache'), '--pack-destination', temporary, ...args],
  { cwd: stage, encoding: 'utf8' }))[0];
  const preview = pack('--dry-run');
  assert.deepEqual(preview.files.map(file => file.path).sort(), [...files, 'package.json'].sort());
  assert.deepEqual(preview.bundled, []);
  const result = pack();
  assert.deepEqual(result.files, preview.files);
  assert.equal(result.integrity, preview.integrity);
  let output = base;
  if (values['output-dir']) output = resolve(values['output-dir']);
  else if (publisher) output = join(base,'local-publisher',publisher.spkiSha256);
  else if (native.mode !== 'adhoc') output = join(base,native.mode,native.teamId ?? native.certSha256);
  mkdirSync(output,{recursive:true});
  const path = join(output, result.filename);
  renameSync(join(temporary, result.filename), path);
  console.log(`${path}\n${result.entryCount} files, ${result.size} bytes, ${result.integrity}`);
}

try { packCandidate(); } finally {
  rmSync(temporary, { recursive: true, force: true });
}
