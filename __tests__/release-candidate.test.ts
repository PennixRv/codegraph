import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inventory, npmPublication, preflight, sealBundle, sourceCommit, verifyBundle, verifyChannels, verifyNpm, verifyPublished } from '../scripts/release-candidate.mjs';
import { npmNotices } from '../scripts/release-notices.mjs';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const write = (root: string, file: string, content = 'fixture payload\n') => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};
function candidate(runnable = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-release-candidate-'));
  roots.push(root);
  const source = path.join(root, 'source');
  const platform = path.join(root, 'platform');
  const main = path.join(root, 'main');
  const version = '1.2.3-test';
  write(source, 'package.json', JSON.stringify({ version }));
  write(source, 'package-lock.json', '{}');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'fixture source');
  const commit = sourceCommit(source);
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'licenses/node.txt', 'licenses/kernel.txt',
    'node', 'bin/codegraph', 'lib/kernel/codegraph-kernel.node', 'lib/dist/index.js', 'lib/dist/index.d.ts',
    'lib/dist/nested/api.d.ts', 'lib/dist/bin/codegraph.js', 'lib/dist/db/schema.sql', 'lib/dist/viewer/index.html',
    'lib/dist/extraction/wasm/tree-sitter-typescript.wasm', 'lib/npm-shim.js', 'lib/npm-sdk.js', 'lib/README.md']) write(platform, file);
  write(platform, 'lib/package.json', JSON.stringify({ version }));
  fs.chmodSync(path.join(platform, 'lib/npm-shim.js'), 0o755);
  write(platform, 'lib/node_modules/fixture-dependency/package.json', '{"name":"fixture-dependency","version":"1.0.0"}');
  write(platform, 'lib/node_modules/fixture-dependency/index.js', 'module.exports = 1;');
  write(platform, 'lib/kernel/build.json', JSON.stringify({
    producer: 'scripts/build-kernel.sh', target: 'linux-x64', source_commit: commit, dirty: false,
    sha256: createHash('sha256').update(fs.readFileSync(path.join(platform, 'lib/kernel/codegraph-kernel.node'))).digest('hex'),
  }));
  if (runnable) {
    write(platform, 'node', `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    write(platform, 'bin/codegraph', '#!/bin/sh\nDIR="$(cd "$(dirname "$0")/.." && pwd)"\nexec "$DIR/node" "$DIR/lib/dist/bin/codegraph.js" "$@"\n');
    fs.chmodSync(path.join(platform, 'node'), 0o755);
    fs.chmodSync(path.join(platform, 'bin/codegraph'), 0o755);
    write(platform, 'lib/dist/bin/codegraph.js', `console.log(${JSON.stringify(version)});`);
    write(platform, 'lib/dist/index.js', 'exports.CodeGraph = class CodeGraph {};');
    for (const file of ['npm-shim.js', 'npm-sdk.js']) fs.copyFileSync(path.resolve('scripts', file), path.join(platform, 'lib', file));
  }
  const manifest = sealBundle(source, platform, 'linux-x64', runnable ? process.version : 'v24.22.1', 'node-archive-checksum', commit);
  for (const file of Object.keys(manifest.files)) {
    let dest: string | undefined;
    if (file.startsWith('lib/dist/') && file.endsWith('.d.ts')) dest = file.slice(4);
    if (['lib/npm-shim.js', 'lib/npm-sdk.js', 'lib/README.md'].includes(file)) dest = file.slice(4);
    if (file === 'LICENSE' || file === 'THIRD_PARTY_NOTICES.txt' || file.startsWith('licenses/')) dest = file;
    if (dest) {
      write(main, dest, fs.readFileSync(path.join(platform, file), 'utf8'));
      fs.chmodSync(path.join(main, dest), fs.statSync(path.join(platform, file)).mode);
    }
  }
  write(main, 'release-manifest.json', JSON.stringify(manifest));
  const common = { license: 'MIT', repository: { type: 'git', url: 'git+https://github.com/PennixRv/codegraph.git' } };
  write(main, 'package.json', JSON.stringify({ name: '@pennixrv/codegraph', version,
    ...common, exports: { '.': { types: './dist/index.d.ts', default: './npm-sdk.js' }, './package.json': './package.json' },
    main: 'npm-sdk.js', bin: { codegraph: 'npm-shim.js' }, types: 'dist/index.d.ts',
    optionalDependencies: { '@pennixrv/codegraph-linux-x64': version } }));
  write(platform, 'package.json', JSON.stringify({ ...common, name: '@pennixrv/codegraph-linux-x64', version,
    os: ['linux'], cpu: ['x64'] }));
  return { root, source, platform, main, version, commit };
}

describe('frozen release candidate', () => {
  it('keeps build and publish on the frozen source and separates publication from building', () => {
    const workflow = fs.readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8');
    expect(workflow.match(/ref: \$\{\{ needs.prepare.outputs.source \}\}/g)).toHaveLength(3);
    expect(workflow).toContain('ref: ${{ github.sha }}');
    expect(workflow.indexOf('id: freeze')).toBeLessThan(workflow.indexOf('name: Promote release notes'));
    expect(workflow).toContain('name: release-notes');
    expect(workflow).toMatch(/attest:\n    runs-on: ubuntu-latest\n    needs: package/);
    expect(workflow).toMatch(/publish:\n    runs-on: ubuntu-latest\n    needs: \[prepare, attest\]/);
    expect(workflow.indexOf('bash scripts/publish-npm.sh')).toBeLessThan(workflow.indexOf('gh release create'));
    expect(workflow).not.toContain('--clobber');
  });
  it('verifies the archive payload and the actual npm pack round trip', () => {
    const c = candidate();
    expect(verifyNpm(c.main, c.platform, c.commit, c.version).source_commit).toBe(c.commit);
    // npm pack can silently omit files that exist in a staging directory.
    for (const dir of [c.main, c.platform]) {
      execFileSync('npm', ['pack', '--ignore-scripts', '--silent',
        '--cache', path.join(c.root, 'cache'), '--pack-destination', c.root], { cwd: dir, encoding: 'utf8' });
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const filename = `${pkg.name.slice(1).replace('/', '-')}-${pkg.version}.tgz`;
      fs.rmSync(dir, { recursive: true });
      fs.mkdirSync(dir);
      execFileSync('tar', ['-xzf', path.join(c.root, filename), '--strip-components=1', '-C', dir]);
    }
    expect(verifyNpm(c.main, c.platform, c.commit, c.version).source_commit).toBe(c.commit);
  });
  it.runIf(process.platform === 'linux' && process.arch === 'x64')('keeps archive and npm extraction separate and exercises all three consumer entries', () => {
    const c = candidate(true);
    const archiveRoot = path.join(c.root, 'codegraph-linux-x64');
    fs.cpSync(c.platform, archiveRoot, { recursive: true });
    execFileSync('tar', ['-czf', path.join(c.root, 'codegraph-linux-x64.tar.gz'), '-C', c.root, 'codegraph-linux-x64']);
    const tarballs = path.join(c.root, 'npm-tarballs');
    fs.mkdirSync(tarballs);
    for (const dir of [c.main, c.platform]) {
      execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--cache', path.join(c.root, 'cache'),
        '--pack-destination', tarballs], { cwd: dir, encoding: 'utf8' });
    }
    expect(verifyChannels(c.source, c.root)).toMatchObject({ source_commit: c.commit, version: c.version });
  });
  it.each(['wrong-source', 'wrong-version', 'wrong-target'])('rejects %s even with an unchanged file inventory', kind => {
    const c = candidate();
    expect(() => verifyBundle(c.platform,
      kind === 'wrong-source' ? 'another-commit' : c.commit,
      kind === 'wrong-version' ? '9.9.9' : c.version,
      kind === 'wrong-target' ? 'linux-arm64' : 'linux-x64')).toThrow(/Wrong source/);
  });
  it.each(['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'licenses/node.txt', 'licenses/kernel.txt',
    'lib/kernel/codegraph-kernel.node'])('rejects missing %s, even if the inventory is rewritten', file => {
    const c = candidate();
    fs.rmSync(path.join(c.platform, file));
    const manifestPath = path.join(c.platform, 'release-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.files = inventory(c.platform);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => verifyBundle(c.platform, c.commit, c.version, 'linux-x64')).toThrow(/Missing release payload or license/);
  });
  it('rejects stale declarations from a different build of the same version', () => {
    const c = candidate();
    write(c.main, 'dist/nested/api.d.ts', 'stale declarations');
    expect(() => verifyNpm(c.main, c.platform, c.commit, c.version)).toThrow(/declarations/);
  });
  it('rejects absent platform dependency and leaves existing managed refusal to the launchers', () => {
    const c = candidate();
    write(c.main, 'package.json', JSON.stringify({ version: c.version }));
    expect(() => verifyNpm(c.main, c.platform, c.commit, c.version)).toThrow(/platform dependency/);
  });
  it('rejects a conflicting exports entry even when the legacy main field is unchanged', () => {
    const c = candidate();
    const file = path.join(c.main, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    pkg.exports['.'].default = './unrelated.js';
    fs.writeFileSync(file, JSON.stringify(pkg));
    expect(() => verifyNpm(c.main, c.platform, c.commit, c.version)).toThrow(/entry points/);
  });
  it('rejects dirty source and a kernel stamped from a different source', () => {
    const c = candidate();
    write(c.source, 'package-lock.json', '{"changed":true}');
    expect(() => sourceCommit(c.source)).toThrow(/Tracked source changes/);
    const manifestPath = path.join(c.platform, 'release-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.inputs.kernel.source_commit = 'old-source';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(() => verifyBundle(c.platform, c.commit, c.version, 'linux-x64')).toThrow(/Kernel/);
  });
  it('rejects untracked source files but permits native candidate reports', () => {
    const c = candidate();
    write(c.source, '.trellis-delegation/attempt/result.json', '{}');
    expect(sourceCommit(c.source)).toBe(c.commit);
    write(c.source, 'untracked.ts');
    expect(() => sourceCommit(c.source)).toThrow(/Untracked source/);
  });
  it('requires proven absence of the tag and both npm versions', async () => {
    const c = candidate();
    const calls: string[] = [];
    await expect(preflight(c.source, async url => {
      calls.push(String(url)); return new Response('', { status: 404 });
    })).resolves.toMatchObject({ available: true });
    expect(calls).toHaveLength(3);
    for (const status of [200, 403, 500]) {
      await expect(preflight(c.source, async () => new Response('', { status }))).rejects.toThrow(
        status === 200 ? /already exists/ : /Cannot establish absence/);
    }
  });
  it('checks downloaded registry bytes, not only metadata or version strings', async () => {
    const c = candidate();
    const tarballs = path.join(c.root, 'npm-tarballs');
    fs.mkdirSync(tarballs);
    for (const name of ['codegraph', 'codegraph-linux-x64']) write(tarballs, `pennixrv-${name}-${c.version}.tgz`, 'verified tarball');
    const integrity = 'sha512-' + createHash('sha512').update('verified tarball').digest('base64');
    const fetcher = (bytes: string, provenance = true, tarballStatus = 200) => async url => {
      const value = String(url);
      if (value.endsWith('.tgz')) return new Response(bytes, { status: tarballStatus });
      const name = decodeURIComponent(value.split('/')[3]).replace('@pennixrv/', '');
      return Response.json({ name: `@pennixrv/${name}`, version: c.version,
        dist: { integrity, tarball: `https://registry.npmjs.org/${name}.tgz`,
          attestations: provenance ? { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } : undefined } });
    };
    await expect(verifyPublished(c.source, c.root, fetcher('verified tarball'))).resolves.toMatchObject({ published_bytes_match: true });
    await expect(verifyPublished(c.source, c.root, fetcher('different build, same version'))).rejects.toThrow(/Published bytes differ/);
    const platform = 'codegraph-linux-x64';
    await expect(npmPublication(c.source, c.root, platform, fetcher('verified tarball'))).resolves.toBe('published');
    await expect(npmPublication(c.source, c.root, platform, fetcher('verified tarball', false))).rejects.toThrow(/Missing npm provenance/);
    await expect(npmPublication(c.source, c.root, platform, fetcher('', true, 404))).resolves.toBe('pending');
    await expect(npmPublication(c.source, c.root, platform, async () => new Response(null, {status: 404}))).resolves.toBe('missing');
    await expect(npmPublication(c.source, c.root, platform, async () => new Response(null, {status: 500}))).rejects.toThrow(/HTTP 500/);
  });
  it('collects actual production packages, including nested dependencies but not absent optional peers', () => {
    const c = candidate();
    const modules = path.join(c.root, 'node_modules');
    const pkg = 'web-tree-sitter';
    write(modules, `${pkg}/package.json`, JSON.stringify({ name: pkg, version: '1.0.0',
      peerDependencies: { '@types/emscripten': '*' }, peerDependenciesMeta: { '@types/emscripten': { optional: true } } }));
    write(modules, `${pkg}/LICENSE`, 'upstream license text');
    write(modules, `${pkg}/node_modules/@scope/child/package.json`, '{"name":"@scope/child","version":"1.0.0"}');
    write(modules, `${pkg}/node_modules/@scope/child/LICENSE`, 'child license text');
    const notices = npmNotices(modules, c.source);
    expect(notices).toContain('upstream license text');
    expect(notices).toContain('child license text');
    expect(notices).not.toContain('@types/emscripten');
    fs.rmSync(path.join(modules, pkg, 'LICENSE'));
    expect(() => npmNotices(modules, c.source)).toThrow(/Missing license text/);
  });
});
