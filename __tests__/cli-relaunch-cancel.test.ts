import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const RELAUNCH = path.resolve(__dirname, '../dist/extraction/wasm-runtime-flags.js');
const SUPERVISION = path.resolve(__dirname, '../dist/bin/command-supervision.js');
const roots: string[] = [];
const children: ChildProcess[] = [];
const ownedPids = new Set<number>();

function script(source: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-relaunch-cancel-'));
  roots.push(root);
  const file = path.join(root, 'entry.cjs');
  fs.writeFileSync(file, source);
  return file;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // A killed orphan may await PID 1's reaping; it is no longer executing.
    return !/^\d+ \(.+\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const pid of ownedPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ }
  }
  ownedPids.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const env = () => ({
  ...process.env,
  CODEGRAPH_WASM_RELAUNCHED: '',
  CODEGRAPH_NO_RELAUNCH: '',
  CODEGRAPH_NO_WATCHDOG: '1',
  CODEGRAPH_PPID_POLL_MS: '200',
});

describe('WASM relaunch supervision', () => {
  it('runs the child once, with the runtime flag, and preserves its exit status', () => {
    const file = script(`
      const { relaunchWithWasmRuntimeFlagsIfNeeded } = require(${JSON.stringify(RELAUNCH)});
      relaunchWithWasmRuntimeFlagsIfNeeded(__filename).then(() => {
        console.log(JSON.stringify(process.execArgv));
        process.exitCode = 7;
      });
    `);
    const result = spawnSync(process.execPath, [file], { encoding: 'utf8', env: env(), timeout: 10_000 });
    expect(result.status, result.stderr).toBe(7);
    expect(JSON.parse(result.stdout)).toContain('--liftoff-only');
  });

  it('retains the in-process fallback when the re-exec cannot start', () => {
    const file = script(`
      const { relaunchWithWasmRuntimeFlagsIfNeeded } = require(${JSON.stringify(RELAUNCH)});
      process.execPath = '/missing-codegraph-runtime';
      relaunchWithWasmRuntimeFlagsIfNeeded(__filename).then(() => console.log('fallback'));
    `);
    const result = spawnSync(process.execPath, [file], { encoding: 'utf8', env: env(), timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('fallback');
  });

  it.skipIf(process.platform !== 'linux').each(['SIGINT', 'SIGTERM'] as const)(
    'forwards %s through a real relaunch, command owner, worker and descendant, then waits for close',
    async (signal) => {
      const descendantSource = `
        process.on(${JSON.stringify(signal)}, () => setTimeout(() => process.exit(0), 100));
        console.log('ready');
        setInterval(() => {}, 60000);
      `;
      const file = script(`
        const { relaunchWithWasmRuntimeFlagsIfNeeded } = require(${JSON.stringify(RELAUNCH)});
        relaunchWithWasmRuntimeFlagsIfNeeded(__filename).then(() => {
          const { installCommandSupervision } = require(${JSON.stringify(SUPERVISION)});
          const supervision = installCommandSupervision('index');
          const { Worker } = require('worker_threads');
          const worker = new Worker('setInterval(() => {}, 60000)', { eval: true });
          const descendant = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}], {
            stdio: ['ignore', 'pipe', 'inherit'],
          });
          const closed = new Promise(resolve => descendant.once('close', resolve));
          let workerReady = false, descendantReady = false;
          const ready = () => {
            if (workerReady && descendantReady) console.log('READY ' + process.pid + ' ' + descendant.pid);
          };
          worker.once('online', () => { workerReady = true; ready(); });
          descendant.stdout.once('data', () => { descendantReady = true; ready(); });
          process.once(${JSON.stringify(signal)}, async () => {
            await Promise.all([worker.terminate(), closed]);
            supervision.stop();
            console.log('DRAINED');
            process.exit(0);
          });
        });
      `);
      const wrapper = spawn(process.execPath, [file], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(wrapper);
      let output = '', errors = '';
      wrapper.stdout!.on('data', chunk => { output += chunk; });
      wrapper.stderr!.on('data', chunk => { errors += chunk; });
      const closed = new Promise<number | null>(resolve => wrapper.once('close', resolve));
      await vi.waitFor(() => expect(output, errors).toMatch(/READY \d+ \d+/), { timeout: 10_000 });
      const [, owner, descendant] = output.match(/READY (\d+) (\d+)/)!;
      for (const pid of [Number(owner), Number(descendant)]) ownedPids.add(pid);
      expect(running(Number(owner))).toBe(true);
      expect(running(Number(descendant))).toBe(true);
      wrapper.kill(signal);
      expect(await closed).toBe(signal === 'SIGINT' ? 130 : 143);
      expect(output, errors).toContain('DRAINED');
      expect(running(Number(owner))).toBe(false);
      expect(running(Number(descendant))).toBe(false);
    },
  );

  it.skipIf(process.platform !== 'linux')('kills a stubborn owned process group instead of leaving an orphan', async () => {
    const file = script(`
      const { relaunchWithWasmRuntimeFlagsIfNeeded } = require(${JSON.stringify(RELAUNCH)});
      relaunchWithWasmRuntimeFlagsIfNeeded(__filename).then(() => {
        process.on('SIGTERM', () => {});
        const child = require('child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 60000)"],
          { stdio: ['ignore', 'pipe', 'inherit'] });
        child.stdout.once('data', () => console.log('READY ' + process.pid + ' ' + child.pid));
      });
    `);
    const wrapper = spawn(process.execPath, [file], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(wrapper);
    let output = '';
    wrapper.stdout!.on('data', chunk => { output += chunk; });
    const closed = new Promise<number | null>(resolve => wrapper.once('close', resolve));
    await vi.waitFor(() => expect(output).toMatch(/READY \d+ \d+/), { timeout: 10_000 });
    const [, owner, descendant] = output.match(/READY (\d+) (\d+)/)!;
    for (const pid of [Number(owner), Number(descendant)]) ownedPids.add(pid);
    wrapper.kill('SIGTERM');
    expect(await closed).toBe(143);
    await vi.waitFor(() => {
      expect(running(Number(owner))).toBe(false);
      expect(running(Number(descendant))).toBe(false);
    });
  }, 20_000);

  it.skipIf(process.platform !== 'linux').each(['self-reexec', 'npm-shim'] as const)(
    'cancels the actual CLI index through %s while its extraction workers are running',
    async (entry) => {
      const observer = script(`
        const { isMainThread } = require('worker_threads');
        require('fs').appendFileSync(process.env.CG_TEST_PROCESS_TRACE,
          JSON.stringify({ pid: process.pid, main: isMainThread }) + '\\n');
      `);
      const root = path.join(path.dirname(observer), 'project');
      const trace = path.join(path.dirname(observer), 'processes.jsonl');
      fs.mkdirSync(root);
      const source = Array.from({ length: 100 }, (_, i) =>
        `export function symbol${i}() { return ${i}; }\n`).join('');
      for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(root, `source${i}.ts`), source);
      CodeGraph.initSync(root).close();
      const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
      let launcher = bin;
      if (entry === 'npm-shim') {
        launcher = path.join(path.dirname(observer), 'npm-shim.js');
        fs.copyFileSync(path.resolve(__dirname, '../scripts/npm-shim.js'), launcher);
        const platformPackage = path.join(path.dirname(observer), 'node_modules/@pennixrv/codegraph-linux-x64');
        fs.mkdirSync(path.join(platformPackage, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(platformPackage, 'package.json'),
          JSON.stringify({ name: '@pennixrv/codegraph-linux-x64', version: '0.0.0-test' }));
        // The real bundle's exec layout, invoking this candidate's actual CLI.
        fs.writeFileSync(path.join(platformPackage, 'bin/codegraph'),
          '#!/bin/sh\nexec "$CG_TEST_NODE" --liftoff-only --require "$CG_TEST_OBSERVER" "$CG_TEST_CLI" "$@"\n',
          { mode: 0o755 });
      }
      const wrapper = spawn(process.execPath, [
        '--require', observer, launcher, 'index', root, '--quiet',
      ], { env: {
        ...env(), CG_TEST_PROCESS_TRACE: trace, CG_TEST_NODE: process.execPath,
        CG_TEST_OBSERVER: observer, CG_TEST_CLI: bin, CODEGRAPH_MANAGED: '1',
      }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(wrapper);
      let errors = '';
      wrapper.stderr!.on('data', chunk => { errors += chunk; });
      const closed = new Promise<number | null>(resolve => wrapper.once('close', resolve));
      let processes: Array<{ pid: number; main: boolean }> = [];
      await vi.waitFor(() => {
        processes = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        for (const entry of processes) ownedPids.add(entry.pid);
        expect(processes.some(entry => !entry.main), errors).toBe(true);
      }, { timeout: 15_000 });
      expect(processes.filter(entry => entry.main)).toHaveLength(2);
      wrapper.kill('SIGTERM');
      if (entry === 'self-reexec') expect(await closed).toBe(143);
      else {
        expect(await closed).toBeNull();
        expect(wrapper.signalCode).toBe('SIGTERM');
      }
      await vi.waitFor(() => {
        for (const entry of processes) expect(running(entry.pid)).toBe(false);
      });
      const reader = CodeGraph.openSync(root, { readOnly: true });
      try {
        expect(reader.getIndexState()).toBe('indexing');
      } finally {
        reader.close();
      }
    },
    30_000,
  );
});
