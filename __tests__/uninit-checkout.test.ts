import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { getDatabasePath } from '../src/db';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const roots: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

function repository(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-uninit-checkout-')));
  roots.push(root);
  git(root, 'init', '-q');
  fs.writeFileSync(path.join(root, 'main.ts'), 'export function mainOnly() { return 1; }\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '.codegraph/\nlinked/\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
  return root;
}

function cli(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--liftoff-only', BIN, ...args], {
    cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
  });
}

afterEach(() => {
  for (const root of roots.splice(0).reverse()) fs.rmSync(root, { recursive: true, force: true });
});

describe('uninit owns the exact checkout, while reads can discover an ancestor', () => {
  it('leaves the main index intact from an unindexed linked tree, submodule or subdirectory', async () => {
    const main = repository();
    const linked = path.join(main, 'linked');
    git(main, 'worktree', 'add', '--detach', linked, 'HEAD');
    const sub = repository();
    git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'submodule');
    const nested = path.join(main, 'src');
    fs.mkdirSync(nested);
    const cg = await CodeGraph.init(main, { index: true });
    cg.close();
    const db = getDatabasePath(main);
    const before = fs.readFileSync(db);

    for (const target of [linked, path.join(main, 'submodule'), nested]) {
      for (const args of [['uninit', '--force'], ['uninit', target, '--force']]) {
        const result = cli(target, ...args);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(`not initialized in ${target}`);
        expect(fs.readFileSync(db)).toEqual(before);
        expect(fs.existsSync(path.join(target, '.codegraph'))).toBe(false);
      }
    }

    const read = cli(nested, 'status', '--json');
    expect(read.status, read.stderr).toBe(0);
    expect(JSON.parse(read.stdout).projectPath).toBe(main);
    expect(JSON.parse(read.stdout).initialized).toBe(true);
  });

  it('removes only the initialized local tree, then permits exact main-tree removal', async () => {
    const main = repository();
    const linked = path.join(main, 'linked');
    git(main, 'worktree', 'add', '--detach', linked, 'HEAD');
    CodeGraph.initSync(main).close();
    CodeGraph.initSync(linked).close();
    const before = fs.readFileSync(getDatabasePath(main));

    const local = cli(linked, 'uninit', '--force');
    expect(local.status, local.stderr).toBe(0);
    expect(local.stdout).toContain(`Removed CodeGraph from ${linked}`);
    expect(fs.existsSync(path.join(linked, '.codegraph'))).toBe(false);
    expect(fs.readFileSync(getDatabasePath(main))).toEqual(before);

    const primary = cli(main, 'uninit', main, '--force');
    expect(primary.status, primary.stderr).toBe(0);
    expect(fs.existsSync(path.join(main, '.codegraph'))).toBe(false);
  });
});
