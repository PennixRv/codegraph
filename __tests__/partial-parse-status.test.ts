import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { endFreshnessMeasurements } from '../src/mcp/index-freshness';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
let root = '';
let graph: CodeGraph | undefined;

afterEach(async () => {
  await endFreshnessMeasurements();
  graph?.close();
  graph = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

function status() {
  return spawnSync(process.execPath, [BIN, 'status', root, '--strict', '--json'], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_DAEMON: '1' },
  });
}

describe('partial C++ parsing preserves a useful but explicitly incomplete graph', () => {
  it('agrees across SDK, stored diagnostics, strict CLI and MCP, then recovers on sync', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-partial-'));
    const source = [
      'int survivor() { return 1; }',
      'const char* broken = R"FILE_TEMPLATE_V1(',
      'struct Hidden { int n; };',
      ')FILE_TEMPLATE_V1";',
      'int lost() { return 2; }',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(root, 'sample.cpp'), source);
    graph = CodeGraph.initSync(root);
    const indexed = await graph.indexAll();
    expect(indexed.success).toBe(true);
    expect(indexed.errors).toContainEqual(expect.objectContaining({
      filePath: 'sample.cpp', code: 'parse_error', incomplete: true,
    }));
    expect(graph.getNodesByKind('function').map((n) => n.name)).toEqual(['survivor']);
    expect(graph.getFile('sample.cpp')!.errors).toEqual(indexed.errors);
    expect(graph.getIndexState()).toBe('partial');
    expect(graph.getIndexHealth().parseErrors).toEqual(['sample.cpp']);

    const handler = new ToolHandler(graph);
    const mcp = await handler.execute('codegraph_status', {});
    expect(mcp.content[0].text).toContain('**Index state:** partial');
    expect(mcp.content[0].text).toContain('sample.cpp');
    const cli = status();
    expect(cli.status, cli.stderr).toBe(1);
    expect(JSON.parse(cli.stdout).index).toMatchObject({ state: 'partial', filesWithParseErrors: 1 });

    await graph.sync();
    expect(graph.getIndexState()).toBe('partial');
    fs.writeFileSync(path.join(root, 'sample.cpp'), 'int survivor() { return 1; }\nint restored() { return survivor(); }\n');
    await graph.sync();
    expect(graph.getFile('sample.cpp')!.errors ?? []).toEqual([]);
    expect(graph.getIndexState()).toBe('complete');
    expect(graph.getNodesByKind('function').map((n) => n.name).sort()).toEqual(['restored', 'survivor']);
    const healthy = status();
    expect(healthy.status, healthy.stderr).toBe(0);
    expect(JSON.parse(healthy.stdout).index.state).toBe('complete');
  });
});
