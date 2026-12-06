import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const roots: string[] = [];
const graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs.splice(0)) graph.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

async function index(files: Record<string, string>): Promise<{ root: string; graph: CodeGraph }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-alias-swap-'));
  roots.push(root);
  write(root, files);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { root, graph };
}

/** Compare every relationship and position, including legitimate import edges. */
function edges(graph: CodeGraph): string[] {
  const nodes = graph.getFiles().flatMap((f) => graph.getNodesInFile(f.path));
  return graph.getOutgoingEdgesFrom(nodes.map((n) => n.id))
    .map((e) => `${e.source}|${e.target}|${e.kind}|${e.line}|${e.column}|${JSON.stringify(e.metadata ?? {})}`)
    .sort();
}

describe('an alias changes identity without adding or removing definitions', () => {
  it('re-resolves a changed target kind and restores a removed module without stale edges', async () => {
    const files = {
      'model.py': 'def Factory():\n    return 1\n',
      'use.py': 'from model import Factory\n\ndef consumer():\n    return Factory()\n',
    };
    const { root, graph } = await index(files);
    files['model.py'] = 'class Factory:\n    pass\n';
    write(root, files);
    await graph.sync();
    expect(edges(graph)).toEqual(edges((await index(files)).graph));
    const factory = graph.getNodesInFile('model.py').find((n) => n.name === 'Factory')!;
    expect(factory.kind).toBe('class');
    const consumer = graph.getNodesByKind('function').find((n) => n.name === 'consumer')!;
    expect(graph.getOutgoingEdges(consumer.id).some((e) => e.target === factory.id && e.kind === 'instantiates')).toBe(true);
    fs.unlinkSync(path.join(root, 'model.py'));
    await graph.sync();
    expect(graph.getNodesInFile('model.py')).toEqual([]);
    files['model.py'] = 'def Factory():\n    return 2\n';
    write(root, files);
    await graph.sync();
    expect(edges(graph)).toEqual(edges((await index(files)).graph));
    const caller = graph.getNodesByKind('function').find((n) => n.name === 'consumer')!;
    expect(graph.getOutgoingEdges(caller.id).some((e) => graph.getNode(e.target)?.name === 'Factory')).toBe(true);
  });

  it('follows a Python package alias in both directions without retaining its old target', async () => {
    const files = {
      'pkg/first.py': 'def work():\n    return 1\n',
      'pkg/second.py': 'def work():\n    return 2\n',
      'pkg/__init__.py': 'from .first import work as alias\n',
      'use.py': 'from pkg import alias\n\ndef consumer():\n    return alias()\n',
    };
    const { root, graph } = await index(files);
    for (const target of ['second', 'first']) {
      files['pkg/__init__.py'] = `from .${target} import work as alias\n`;
      write(root, files);
      const when = new Date(Date.now() + (target === 'first' ? 4000 : 2000));
      fs.utimesSync(path.join(root, 'pkg/__init__.py'), when, when);
      await graph.sync();
      const fresh = await index(files);
      expect(edges(graph)).toEqual(edges(fresh.graph));
      const caller = graph.getNodesByKind('function').find((n) => n.name === 'consumer')!;
      expect(graph.getOutgoingEdges(caller.id).filter((e) => e.kind === 'calls')
        .map((e) => graph.getNode(e.target)!.filePath)).toEqual([`pkg/${target}.py`]);
    }
  });

  it.each([
    ['const', 'export const alias = first;\n', 'export const alias = second;\n'],
    ['local export', 'export { first as alias };\n', 'export { second as alias };\n'],
    ['object member', 'export const api = { run: first };\n', 'export const api = { run: second };\n'],
  ])('%s: both swap directions converge exactly to a fresh fixture index', async (kind, before, after) => {
    const declarations = 'export function first() { return 1; }\nexport function second() { return 2; }\n';
    const reader = kind === 'object member'
      ? "import { api } from './impl';\nexport function consumer() { return api.run(); }\n"
      : "import { alias } from './impl';\nexport function consumer() { return alias(); }\n";
    const files = { 'impl.ts': declarations + before, 'use.ts': reader };
    const { root, graph } = await index(files);
    for (const [binding, target] of [[after, 'second'], [before, 'first']]) {
      files['impl.ts'] = declarations + binding;
      write(root, files);
      // Make successive swaps observable even on a coarse-mtime filesystem.
      const when = new Date(Date.now() + (target === 'first' ? 4000 : 2000));
      fs.utimesSync(path.join(root, 'impl.ts'), when, when);
      await graph.sync();
      const fresh = await index(files);
      expect(edges(graph)).toEqual(edges(fresh.graph));
      const consumer = graph.getNodesByKind('function').find((n) => n.name === 'consumer')!;
      expect(graph.getOutgoingEdges(consumer.id).filter((e) => e.kind === 'calls')
        .map((e) => graph.getNode(e.target)!.name)).toEqual([target]);
      expect(graph.getOutgoingEdgesFrom(graph.getNodesInFile('use.ts').map((n) => n.id))
        .some((e) => e.kind === 'imports')).toBe(true);
    }
  });
});
