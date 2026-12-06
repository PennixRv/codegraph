import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { inventory, sourceCommit, verifyKernel } from '../scripts/release-candidate.mjs';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function write(root: string, file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}
function fixture() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-release-producer-'));
  roots.push(work);
  const root = path.join(work, 'source');
  for (const name of ['build-kernel.sh', 'release-candidate.mjs', 'release-notices.mjs']) {
    write(root, `scripts/${name}`, fs.readFileSync(path.resolve('scripts', name), 'utf8'));
  }
  write(root, '.gitignore', 'codegraph-kernel/target/\ncodegraph-kernel/prebuilds/\ndist/\nui/dist/\n');
  write(root, 'codegraph-kernel/Cargo.toml', '# isolated producer fixture\n');
  write(root, 'codegraph-kernel/grammars/fixture/LICENSE', 'fixture grammar license\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'producer fixture');
  const bin = path.join(work, 'bin');
  write(bin, 'cargo', `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'metadata') { console.log('{"packages":[]}'); process.exit(0); }
if (args.includes('--target-dir') && !args.includes('--locked')) process.exit(8);
if (process.env.TEST_CARGO_MODE === 'fail') process.exit(7);
if (process.env.TEST_CARGO_MODE === 'missing') process.exit(0);
const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : '';
const output = args.includes('--target-dir') ? args[args.indexOf('--target-dir') + 1] : path.resolve('target');
const lib = path.join(output, target, 'release/libcodegraph_kernel.so');
fs.mkdirSync(path.dirname(lib), {recursive:true}); fs.writeFileSync(lib, 'fixture newly built binary');
if (process.env.TEST_CARGO_MODE === 'dirty') fs.appendFileSync('Cargo.toml', '# changed during build');
if (process.env.TEST_CARGO_MODE === 'head') {
  fs.appendFileSync('Cargo.toml', '# committed during build');
  require('node:child_process').execFileSync('git', ['commit', '-am', 'source drift'], {stdio:'ignore'});
}
`);
  fs.chmodSync(path.join(bin, 'cargo'), 0o755);
  write(bin, 'rustup', '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(bin, 'rustup'), 0o755);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const dest = path.join(root, 'codegraph-kernel/prebuilds/linux-x64');
  const build = (mode = '', release = true) => spawnSync('bash', [
    'scripts/build-kernel.sh', ...(release ? ['--release-candidate'] : []),
    '--target', 'x86_64-unknown-linux-gnu',
  ], { cwd: root, env: { ...env, TEST_CARGO_MODE: mode }, encoding: 'utf8' });
  const notices = () => spawnSync(process.execPath, ['scripts/release-notices.mjs', 'kernel', root, dest],
    { cwd: root, env, encoding: 'utf8' });
  return { root, dest, build, notices, env };
}

describe.runIf(process.platform === 'linux' && process.arch === 'x64')('release producers in isolated source trees', () => {
  it('binds only a successful fresh locked build, then collects notices without restamping', () => {
    const f = fixture();
    write(f.root, 'codegraph-kernel/target/x86_64-unknown-linux-gnu/release/libcodegraph_kernel.so', 'old ignored library');
    expect(f.build().status).toBe(0);
    expect(fs.readFileSync(path.join(f.dest, 'codegraph-kernel.node'), 'utf8')).toBe('fixture newly built binary');
    expect(verifyKernel(f.dest, sourceCommit(f.root), 'linux-x64').producer).toBe('scripts/build-kernel.sh');
    const proof = fs.readFileSync(path.join(f.dest, 'build.json'), 'utf8');
    expect(f.notices().status).toBe(0);
    expect(fs.readFileSync(path.join(f.dest, 'build.json'), 'utf8')).toBe(proof);
    expect(fs.readFileSync(path.join(f.dest, 'licenses.txt'), 'utf8')).toContain('fixture grammar license');
    expect(fs.readdirSync(path.join(f.root, 'codegraph-kernel/target')).some(name => name.startsWith('release-build.'))).toBe(false);
  });
  it('refuses to stamp an arbitrary old binary when notices are rerun alone', () => {
    const f = fixture();
    write(f.dest, 'codegraph-kernel.node', 'not-built-for-this-candidate');
    const result = f.notices();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Missing kernel release-builder provenance');
    expect(fs.existsSync(path.join(f.dest, 'build.json'))).toBe(false);
    expect(fs.readFileSync(path.join(f.dest, 'codegraph-kernel.node'), 'utf8')).toBe('not-built-for-this-candidate');
  });
  it('rejects an altered binary rather than assigning it new provenance', () => {
    const f = fixture();
    expect(f.build().status).toBe(0);
    const proof = fs.readFileSync(path.join(f.dest, 'build.json'), 'utf8');
    write(f.dest, 'codegraph-kernel.node', 'stale binary');
    const result = f.notices();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('provenance');
    expect(fs.readFileSync(path.join(f.dest, 'build.json'), 'utf8')).toBe(proof);
    expect(fs.existsSync(path.join(f.dest, 'licenses.txt'))).toBe(false);
  });
  it.each(['fail', 'missing', 'dirty', 'head'])('invalidates old proof on build failure or source drift: %s', mode => {
    const f = fixture();
    expect(f.build().status).toBe(0);
    expect(f.notices().status).toBe(0);
    expect(f.build(mode).status).not.toBe(0);
    expect(fs.existsSync(path.join(f.dest, 'build.json'))).toBe(false);
    expect(fs.existsSync(path.join(f.dest, 'licenses.txt'))).toBe(false);
    expect(f.notices().status).not.toBe(0);
  });
  it('allows ordinary dirty development builds, without keeping release proof', () => {
    const f = fixture();
    expect(f.build().status).toBe(0);
    write(f.root, 'codegraph-kernel/Cargo.toml', '# developer changes\n');
    expect(f.build('', false).status).toBe(0);
    expect(fs.existsSync(path.join(f.dest, 'codegraph-kernel.node'))).toBe(true);
    expect(fs.existsSync(path.join(f.dest, 'build.json'))).toBe(false);
    expect(f.build().status).not.toBe(0);
  });
  it('cannot relabel another compiler target as a Linux x64 release', () => {
    const f = fixture();
    const result = spawnSync('bash', ['scripts/build-kernel.sh', '--release-candidate',
      '--target', 'aarch64-unknown-linux-gnu', '--platform', 'linux-x64'],
    { cwd: f.root, env: f.env, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--platform cannot relabel another target');
    expect(fs.existsSync(path.join(f.dest, 'build.json'))).toBe(false);
  });
  it('cleans orphan JS, declarations and WASM before staging the bundle inventory', () => {
    const f = fixture();
    for (const ext of ['js', 'd.ts', 'wasm']) write(f.root, `dist/old-orphan.${ext}`, 'previous build');
    write(f.root, 'ui/dist/keep.txt', 'independent build');
    write(f.root, 'src/keep.ts', 'user source');
    write(f.root, 'package.json', JSON.stringify({ scripts: {
      clean: JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).scripts.clean,
      build: `node -e "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/new.js','fresh')"`,
    } }));
    for (const name of ['npm-shim.js', 'npm-sdk.js']) write(f.root, `scripts/${name}`, 'fixture wrapper');
    write(f.root, 'README.md', 'fixture readme');
    const recipe = fs.readFileSync(path.resolve('scripts/build-bundle.sh'), 'utf8');
    const buildAndStage = recipe.slice(recipe.indexOf('# 2. Build'), recipe.indexOf('# The browser viewer'));
    const work = path.dirname(f.root);
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', buildAndStage], {
      cwd: f.root, env: { ...process.env, ROOT: f.root, WORK: work, TARGET: 'linux-x64' }, encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    const files = inventory(path.join(work, 'codegraph-linux-x64'));
    expect(files['lib/dist/new.js']).toBeDefined();
    for (const ext of ['js', 'd.ts', 'wasm']) {
      expect(files[`lib/dist/old-orphan.${ext}`]).toBeUndefined();
      expect(fs.existsSync(path.join(f.root, `dist/old-orphan.${ext}`))).toBe(false);
    }
    expect(fs.readFileSync(path.join(f.root, 'ui/dist/keep.txt'), 'utf8')).toBe('independent build');
    expect(fs.readFileSync(path.join(f.root, 'src/keep.ts'), 'utf8')).toBe('user source');
  });
});
