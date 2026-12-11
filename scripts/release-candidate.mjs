#!/usr/bin/env node
// One inventory follows the bundle through both distribution channels.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const manifestName = 'release-manifest.json';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8' }).trim();
function requireValue(condition, message) {
  if (!condition) throw new Error(`${message}; rebuild the frozen candidate, do not reuse cached release files.`);
}

export function sourceCommit(root) {
  requireValue(!run('git', ['status', '--porcelain', '--untracked-files=no'], root),
    'Tracked source changes are not a release candidate');
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard'], root)
    .split('\n').filter(file => file && !file.startsWith('.trellis-delegation/'));
  requireValue(untracked.length === 0, `Untracked source files: ${untracked.join(', ')}`);
  return run('git', ['rev-parse', 'HEAD'], root);
}

export function verifyKernel(dir, commit, target) {
  requireValue(fs.existsSync(path.join(dir, 'build.json')) &&
    fs.existsSync(path.join(dir, 'codegraph-kernel.node')), 'Missing kernel release-builder provenance');
  const kernel = readJson(path.join(dir, 'build.json'));
  requireValue(kernel.producer === 'scripts/build-kernel.sh' &&
    kernel.sha256 === sha(path.join(dir, 'codegraph-kernel.node')) &&
    kernel.source_commit === commit && kernel.dirty === false && kernel.target === target,
  'Kernel lacks matching release-builder provenance');
  return kernel;
}

export function inventory(root) {
  const result = {};
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const relative = path.relative(root, file).split(path.sep).join('/');
      if (relative === manifestName || relative === 'package.json') continue;
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        const resolved = path.resolve(path.dirname(file), target);
        requireValue(resolved.startsWith(path.resolve(root) + path.sep), `External symlink: ${relative}`);
        result[relative] = { link: target };
      } else if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) result[relative] = { sha256: sha(file), executable: Boolean(stat.mode & 0o111) };
      else throw new Error(`Unsupported release entry: ${relative}`);
    }
  }
  visit(root);
  return result;
}

export function verifyBundle(dir, commit, version, target) {
  const manifest = readJson(path.join(dir, manifestName));
  requireValue(manifest.format === 1 && manifest.source_commit === commit &&
    manifest.version === version && manifest.target === target, 'Wrong source, version or target in bundle');
  requireValue(readJson(path.join(dir, 'lib/package.json')).version === version, 'Wrong bundled app version');
  requireValue(JSON.stringify(manifest.files) === JSON.stringify(inventory(dir)), 'Bundle inventory differs');
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'licenses/node.txt', 'licenses/kernel.txt',
    'lib/kernel/codegraph-kernel.node', 'lib/dist/index.js', 'lib/dist/index.d.ts',
    'lib/dist/bin/codegraph.js', 'lib/dist/db/schema.sql', 'lib/dist/viewer/index.html',
    'lib/npm-shim.js', 'lib/npm-sdk.js', 'lib/README.md', 'bin/codegraph', 'node']) {
    requireValue(manifest.files[file]?.sha256 && fs.statSync(path.join(dir, file)).size > 0,
      `Missing release payload or license: ${file}`);
  }
  requireValue(JSON.stringify(manifest.inputs.kernel) ===
    JSON.stringify(verifyKernel(path.join(dir, 'lib/kernel'), commit, target)),
  'Kernel provenance differs from the bundle manifest');
  return manifest;
}

export function sealBundle(root, dir, target, nodeVersion, nodeArchiveSha, expectedCommit) {
  const commit = sourceCommit(root);
  requireValue(commit === expectedCommit, 'Source changed during the build');
  requireValue(target === 'linux-x64', 'Pennix releases support Linux x64 only');
  const kernel = verifyKernel(path.join(dir, 'lib/kernel'), commit, target);
  const manifest = {
    format: 1, source_commit: commit, version: readJson(path.join(root, 'package.json')).version,
    target, inputs: {
      package_lock_sha256: sha(path.join(root, 'package-lock.json')),
      node: { version: nodeVersion, archive_sha256: nodeArchiveSha },
      kernel,
    },
    files: inventory(dir),
  };
  fs.writeFileSync(path.join(dir, manifestName), JSON.stringify(manifest, null, 2) + '\n');
  return verifyBundle(dir, commit, manifest.version, target);
}

export function verifyNpm(main, platform, commit, version) {
  const manifest = verifyBundle(platform, commit, version, 'linux-x64');
  requireValue(JSON.stringify(readJson(path.join(main, manifestName))) === JSON.stringify(manifest),
    'npm main and platform candidates differ');
  const pkg = readJson(path.join(main, 'package.json'));
  const platformPkg = readJson(path.join(platform, 'package.json'));
  requireValue(pkg.name === '@pennixrv/codegraph' && pkg.version === version &&
    pkg.optionalDependencies?.['@pennixrv/codegraph-linux-x64'] === version &&
    Object.keys(pkg.optionalDependencies).length === 1 &&
    pkg.main === 'npm-sdk.js' && pkg.bin?.codegraph === 'npm-shim.js' &&
    pkg.types === 'dist/index.d.ts' && pkg.exports?.['.']?.default === './npm-sdk.js' &&
    pkg.exports?.['.']?.types === './dist/index.d.ts' && pkg.exports?.['./package.json'] === './package.json',
  'npm entry points or platform dependency differ');
  const repository = 'git+https://github.com/PennixRv/codegraph.git';
  requireValue(pkg.license === 'MIT' && platformPkg.license === 'MIT' &&
    pkg.repository?.url === repository && platformPkg.repository?.url === repository,
  'npm license or source repository declaration differs');
  requireValue(platformPkg.name === '@pennixrv/codegraph-linux-x64' && platformPkg.version === version &&
    JSON.stringify(platformPkg.os) === '["linux"]' && JSON.stringify(platformPkg.cpu) === '["x64"]',
  'Missing or incorrect npm platform package');
  const expected = {};
  for (const [file, value] of Object.entries(manifest.files)) {
    let destination;
    if (file.startsWith('lib/dist/') && file.endsWith('.d.ts')) destination = file.slice(4);
    if (['lib/npm-shim.js', 'lib/npm-sdk.js', 'lib/README.md'].includes(file)) destination = file.slice(4);
    if (file === 'LICENSE' || file === 'THIRD_PARTY_NOTICES.txt' || file.startsWith('licenses/')) destination = file;
    if (destination) expected[destination] = value;
  }
  const actual = inventory(main);
  requireValue(JSON.stringify(Object.entries(actual).sort()) === JSON.stringify(Object.entries(expected).sort()),
    'npm main declarations, launchers or licenses differ from the archive');
  return manifest;
}

export function verifyChannels(root, release) {
  const commit = sourceCommit(root);
  const version = readJson(path.join(root, 'package.json')).version;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-release-check-'));
  try {
    const archive = path.join(release, 'codegraph-linux-x64.tar.gz');
    run('tar', ['-xzf', archive, '-C', work]);
    const bundle = path.join(work, 'codegraph-linux-x64');
    const manifest = verifyBundle(bundle, commit, version, 'linux-x64');
    fs.mkdirSync(path.join(work, 'packed'));
    for (const name of ['codegraph', 'codegraph-linux-x64']) {
      const dest = path.join(work, 'packed', name);
      fs.mkdirSync(dest);
      run('tar', ['-xzf', path.join(release, 'npm-tarballs', `pennixrv-${name}-${version}.tgz`), '-C', dest]);
    }
    const main = path.join(work, 'packed/codegraph/package');
    const platform = path.join(work, 'packed/codegraph-linux-x64/package');
    const npmManifest = verifyNpm(main, platform, commit, version);
    requireValue(JSON.stringify(manifest) === JSON.stringify(npmManifest), 'Distribution channels differ');
    // Resolve the real npm layout, not a substitute module or the source dist.
    const modules = path.join(work, 'node_modules/@pennixrv');
    fs.mkdirSync(modules, { recursive: true });
    fs.renameSync(platform, path.join(modules, 'codegraph-linux-x64'));
    fs.renameSync(main, path.join(modules, 'codegraph'));
    const home = path.join(work, 'home');
    fs.mkdirSync(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'), XDG_CACHE_HOME: path.join(home, '.cache'),
      CODEGRAPH_INSTALL_DIR: path.join(home, '.codegraph'), CODEGRAPH_MANAGED: '1',
      CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_PROMPT_HOOK: '1' };
    for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'HERMES_HOME', 'QWEN_HOME',
      'DSH_HOME', 'GROK_HOME', 'KIMI_CODE_HOME', 'QODER_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) delete env[key];
    const exec = (command, args) => execFileSync(command, args, { cwd: work, env, encoding: 'utf8', timeout: 60_000 }).trim();
    requireValue(exec(path.join(bundle, 'node'), ['--version']) === manifest.inputs.node.version, 'Wrong bundled Node');
    requireValue(exec(path.join(bundle, 'bin/codegraph'), ['--version']) === version, 'Archive CLI failed');
    requireValue(exec(path.join(bundle, 'node'), [path.join(modules, 'codegraph/npm-shim.js'), '--version']) === version,
      'npm CLI failed');
    requireValue(exec(path.join(bundle, 'node'), ['--liftoff-only', '-e',
      'const sdk=require("@pennixrv/codegraph"); console.log(typeof sdk.CodeGraph)']) === 'function',
    'npm SDK failed');
    return { source_commit: commit, version, target: manifest.target, files: Object.keys(manifest.files).length,
      archive: sha(archive), npm: ['codegraph', 'codegraph-linux-x64'].map(name => ({
        name, sha256: sha(path.join(release, 'npm-tarballs', `pennixrv-${name}-${version}.tgz`)),
      })) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export async function preflight(root, fetcher = fetch) {
  const version = readJson(path.join(root, 'package.json')).version;
  const checks = [
    [`https://api.github.com/repos/PennixRv/codegraph/git/ref/tags/v${encodeURIComponent(version)}`, `tag v${version}`,
      process.env.GH_TOKEN ? { Authorization: `Bearer ${process.env.GH_TOKEN}` } : {}],
    ...['codegraph', 'codegraph-linux-x64'].map(name => [
      `https://registry.npmjs.org/${encodeURIComponent(`@pennixrv/${name}`)}/${encodeURIComponent(version)}`,
      `@pennixrv/${name}@${version}`, {},
    ]),
  ];
  for (const [url, label, headers] of checks) {
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (response.status === 200) throw new Error(`${label} already exists; stop and have the owner select a new immutable version, never overwrite it.`);
    if (response.status !== 404) throw new Error(`Cannot establish absence of ${label}: HTTP ${response.status}; no publication is authorized by this check.`);
  }
  return { version, available: true };
}

const npmPackages = ['codegraph-linux-x64', 'codegraph'];

export async function npmPublication(root, release, name, fetcher = fetch) {
  const version = readJson(path.join(root, 'package.json')).version;
  if (!npmPackages.includes(name)) throw new Error(`Unknown npm release package: ${name}`);
  const response = await fetcher(`https://registry.npmjs.org/${encodeURIComponent(`@pennixrv/${name}`)}/${encodeURIComponent(version)}`,
    { signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return 'missing';
  requireValue(response.ok, `Cannot read published ${name}@${version}: HTTP ${response.status}`);
  const metadata = await response.json();
  requireValue(metadata.name === `@pennixrv/${name}` && metadata.version === version, 'Wrong registry candidate');
  requireValue(metadata.dist?.attestations?.provenance?.predicateType === 'https://slsa.dev/provenance/v1',
    `Missing npm provenance for ${name}@${version}`);
  const url = new URL(metadata.dist?.tarball);
  requireValue(url.protocol === 'https:' && url.hostname === 'registry.npmjs.org', 'Unexpected registry tarball origin');
  const tarball = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
  if (tarball.status === 404) return 'pending';
  requireValue(tarball.ok, `Cannot read published tarball ${name}: HTTP ${tarball.status}`);
  const actual = createHash('sha512').update(Buffer.from(await tarball.arrayBuffer())).digest('base64');
  const expected = createHash('sha512').update(fs.readFileSync(
    path.join(release, 'npm-tarballs', `pennixrv-${name}-${version}.tgz`))).digest('base64');
  requireValue(actual === expected && metadata.dist.integrity === `sha512-${expected}`,
    `Published bytes differ from verified local ${name}@${version}`);
  return 'published';
}

export async function verifyPublished(root, release, fetcher = fetch) {
  const version = readJson(path.join(root, 'package.json')).version;
  for (const name of npmPackages) {
    requireValue(await npmPublication(root, release, name, fetcher) === 'published',
      `Published ${name}@${version} metadata or tarball is not yet available (HTTP 404)`);
  }
  return { version, published_bytes_match: true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, ...args] = process.argv.slice(2);
    let result;
    if (action === 'source') result = sourceCommit(args[0]);
    else if (action === 'seal') result = sealBundle(...args);
    else if (action === 'bundle') result = verifyBundle(...args);
    else if (action === 'npm') result = verifyNpm(...args);
    else if (action === 'channels') result = verifyChannels(...args);
    else if (action === 'preflight') result = await preflight(...args);
    else if (action === 'npm-publication') result = await npmPublication(...args);
    else if (action === 'published') result = await verifyPublished(...args);
    else throw new Error('Usage: release-candidate.mjs source|seal|bundle|npm|channels|preflight|npm-publication|published <paths and candidate>');
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[release-candidate] ${error.message}`);
    process.exitCode = 1;
  }
}
