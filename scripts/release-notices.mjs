#!/usr/bin/env node
// Collect the texts, not just SPDX labels, for code embedded in the payload.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const [action, root, dest, nodeLicense] = process.argv.slice(2);
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const section = (name, source, text) => `\n## ${name}\nSource: ${source}\n\n${text.trim()}\n`;
function licenseFiles(dir) {
  const found = [];
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && /licen[cs]e|copying|notice|^ofl(?:\.|$)/i.test(entry.name)) found.push(file);
    }
  }
  visit(dir);
  return found.sort();
}
function texts(name, dir, source, sourceRoot = root) {
  const files = licenseFiles(dir);
  const included = files.map(file => section(name, `${source} (${path.relative(dir, file)})`, read(file))).join('');
  if (files.some(file => path.dirname(file) === dir)) return included;
  const fallback = path.join(sourceRoot, 'scripts/release-licenses', `${name.startsWith('napi') ? 'napi-rs' : name}.json`);
  if (!fs.existsSync(fallback)) throw new Error(`Missing license text for ${name}; add its upstream notice before releasing.`);
  return included + json(fallback).map(item => section(name, item.source, item.text)).join('');
}

export function viewerNotices(sourceRoot, moduleIds) {
  const packages = new Set();
  for (const id of moduleIds) {
    if (!id.includes('node_modules') || !path.isAbsolute(id)) continue;
    let dir = path.dirname(id.split('?')[0]);
    while (!fs.existsSync(path.join(dir, 'package.json'))) {
      const parent = path.dirname(dir);
      if (parent === dir) throw new Error(`Cannot locate viewer module license: ${id}`);
      dir = parent;
    }
    packages.add(dir);
  }
  // CSS font assets are emitted separately from Rollup's JS module graph.
  for (const name of ['@fontsource-variable/archivo', '@fontsource/ibm-plex-mono']) {
    packages.add(path.join(sourceRoot, 'node_modules', name));
  }
  return [...packages].sort().map(dir => {
    const pkg = json(path.join(dir, 'package.json'));
    return texts(pkg.name, dir, `${pkg.name}@${pkg.version}; ${JSON.stringify(pkg.license)}`, sourceRoot);
  }).join('');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) try {
  if (action === 'kernel') {
    const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1',
      '--manifest-path', path.join(root, 'codegraph-kernel/Cargo.toml')], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    let notice = 'CodeGraph native kernel and linked dependencies\n';
    for (const pkg of metadata.packages) {
      if (pkg.name === 'codegraph-kernel') continue;
      notice += texts(pkg.name, path.dirname(pkg.manifest_path), `${pkg.name}@${pkg.version}; ${pkg.license}`);
    }
    for (const name of fs.readdirSync(path.join(root, 'codegraph-kernel/grammars')).sort()) {
      notice += texts(`tree-sitter-${name}`, path.join(root, 'codegraph-kernel/grammars', name), 'vendored kernel grammar');
    }
    fs.writeFileSync(path.join(dest, 'licenses.txt'), notice);
    const binary = path.join(dest, 'codegraph-kernel.node');
    fs.writeFileSync(path.join(dest, 'build.json'), JSON.stringify({
      source_commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      dirty: Boolean(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }).trim()),
      sha256: createHash('sha256').update(fs.readFileSync(binary)).digest('hex'),
    }, null, 2) + '\n');
  } else if (action === 'bundle') {
    fs.mkdirSync(path.join(dest, 'licenses'), { recursive: true });
    fs.copyFileSync(path.join(root, 'LICENSE'), path.join(dest, 'LICENSE'));
    fs.copyFileSync(nodeLicense, path.join(dest, 'licenses/node.txt'));
    fs.copyFileSync(path.join(dest, 'lib/kernel/licenses.txt'), path.join(dest, 'licenses/kernel.txt'));
    let notice = 'CodeGraph third-party notices\nNode and kernel notices are also in licenses/.\n';
    const seen = new Set();
    function npmPackage(dir) {
      const pkg = json(path.join(dir, 'package.json'));
      const key = `${pkg.name}@${pkg.version}`;
      if (seen.has(key)) return;
      seen.add(key);
      notice += texts(pkg.name, dir, `${key}; ${JSON.stringify(pkg.license)}`);
      for (const name of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }).sort()) {
        let parent = dir;
        while (!fs.existsSync(path.join(parent, 'node_modules', name, 'package.json'))) {
          const next = path.dirname(parent);
          if (next === parent) throw new Error(`Cannot resolve notice dependency ${name} from ${pkg.name}`);
          parent = next;
        }
        npmPackage(path.join(parent, 'node_modules', name));
      }
    }
    const lib = path.join(dest, 'lib');
    for (const name of Object.keys(json(path.join(lib, 'package.json')).dependencies).sort()) {
      npmPackage(path.join(lib, 'node_modules', name));
    }
    notice += read(path.join(lib, 'dist/viewer/THIRD_PARTY_NOTICES.txt'));
    for (const file of fs.readdirSync(path.join(root, 'scripts/release-licenses')).sort()) {
      const name = file.replace(/\.json$/, '');
      notice += json(path.join(root, 'scripts/release-licenses', file)).map(item => section(name, item.source, item.text)).join('');
    }
    const all = notice + read(path.join(dest, 'licenses/kernel.txt'));
    const aliases = { tsx: 'typescript', c_sharp: 'c-sharp', cfscript: 'cfml', cfquery: 'cfml', terraform: 'hcl' };
    for (const file of fs.readdirSync(path.join(lib, 'dist/extraction/wasm'))) {
      if (!file.endsWith('.wasm')) continue;
      const name = file.replace(/^tree-sitter-/, '').replace(/\.wasm$/, '');
      if (!all.includes(`## tree-sitter-${aliases[name] || name}\n`)) {
        throw new Error(`Missing grammar license text for ${file}`);
      }
    }
    fs.writeFileSync(path.join(dest, 'THIRD_PARTY_NOTICES.txt'), notice);
  } else throw new Error('Usage: release-notices.mjs kernel|bundle <source-root> <stage> [node-license]');
} catch (error) {
  console.error(`[release-notices] ${error.message}`);
  process.exitCode = 1;
}
