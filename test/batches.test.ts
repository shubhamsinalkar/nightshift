import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOrder,
  type Batch,
  type BatchesFile,
  fallbackOrder,
  fileSlug,
  groupIssues,
  issueKeys,
  loadOrBuildBatches,
  readBatchesFile,
  shortRule,
  summarizeBatches,
} from '../src/batches.ts';
import type { SonarIssue } from '../src/sonar.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const P = 'shubhamsinalkar_expr-eval';

function issues(rule: string, file: string, count: number, firstLine = 1): SonarIssue[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `${rule}-${file}-${i}`,
    rule: `javascript:${rule}`,
    component: `${P}:${file}`,
    line: firstLine + i,
    message: `msg ${rule}`,
  }));
}

describe('shortRule / fileSlug', () => {
  it('strips the language prefix from a rule key', () => {
    expect(shortRule('javascript:S7773')).toBe('S7773');
    expect(shortRule('S7773')).toBe('S7773');
  });

  it('slugs the path below src/ without its extension', () => {
    expect(fileSlug('src/functions.js')).toBe('functions');
    expect(fileSlug('src/token-stream.js')).toBe('token-stream');
    expect(fileSlug('src/a/b_c.js')).toBe('a-b-c');
    expect(fileSlug('src/functions.js', true)).toBe('functions-js');
  });

  it('trims leading and trailing dashes, and never returns an empty slug', () => {
    expect(fileSlug('src/__a__.js')).toBe('a');
    expect(fileSlug('src/__.js')).toBe('root');
  });
});

describe('groupIssues', () => {
  it('makes one batch per rule and file, with ids <rule>__<slug>', () => {
    const batches = groupIssues([
      ...issues('S7773', 'src/functions.js', 5),
      ...issues('S6534', 'src/functions.js', 2),
      ...issues('S7773', 'src/token-stream.js', 3),
    ]);
    expect(batches.map((b) => [b.batchId, b.rule, b.ruleKey, b.file, b.issues.length])).toEqual([
      ['S6534__functions', 'S6534', 'javascript:S6534', 'src/functions.js', 2],
      ['S7773__functions', 'S7773', 'javascript:S7773', 'src/functions.js', 5],
      ['S7773__token-stream', 'S7773', 'javascript:S7773', 'src/token-stream.js', 3],
    ]);
  });

  it('keeps only files under src/', () => {
    const batches = groupIssues([
      ...issues('S7773', 'test/operators.js', 29),
      ...issues('S8564', 'package.json', 1),
      ...issues('S1523', 'src/expression.js', 1),
      { key: 'x', rule: 'javascript:S1', component: `${P}:src/../test/a.js`, message: 'm' },
    ]);
    expect(batches.map((b) => b.batchId)).toEqual(['S1523__expression']);
  });

  it('keeps exactly 15 issues in one batch without a part suffix', () => {
    const batches = groupIssues(issues('S6534', 'src/functions.js', 15));
    expect(batches.map((b) => [b.batchId, b.issues.length])).toEqual([['S6534__functions', 15]]);
  });

  it('splits more than 15 issues into parts of at most 15, in line order', () => {
    const shuffled = issues('S7773', 'src/functions.js', 31).reverse();
    const batches = groupIssues(shuffled);
    expect(batches.map((b) => [b.batchId, b.issues.length])).toEqual([
      ['S7773__functions__p1', 15],
      ['S7773__functions__p2', 15],
      ['S7773__functions__p3', 1],
    ]);
    expect(batches[0]!.issues.map((i) => i.line)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(batches[2]!.issues[0]!.line).toBe(31);
  });

  it('honours a custom batch size and rejects a bad one', () => {
    expect(groupIssues(issues('S1', 'src/a.js', 5), { maxPerBatch: 2 }).map((b) => b.batchId)).toEqual([
      'S1__a__p1',
      'S1__a__p2',
      'S1__a__p3',
    ]);
    expect(() => groupIssues([], { maxPerBatch: 0 })).toThrow(RangeError);
  });

  it('gives colliding file slugs their extension', () => {
    const batches = groupIssues([...issues('S1', 'src/a.js', 1), ...issues('S1', 'src/a.ts', 1)]);
    expect(batches.map((b) => b.batchId)).toEqual(['S1__a-js', 'S1__a-ts']);
  });

  it('ignores duplicate issue keys and does not depend on input order', () => {
    const input = [...issues('S1', 'src/a.js', 3), ...issues('S2', 'src/b.js', 2)];
    const a = groupIssues([...input, input[0]!]);
    const b = groupIssues([...input].reverse());
    expect(a).toEqual(b);
    expect(issueKeys(a[0]!)).toEqual(['S1-src/a.js-0', 'S1-src/a.js-1', 'S1-src/a.js-2']);
  });

  it('keeps line and message, and tolerates issues without a line', () => {
    const [batch] = groupIssues([
      { key: 'k2', rule: 'javascript:S1', component: `${P}:src/a.js`, line: 4, message: 'four' },
      { key: 'k1', rule: 'javascript:S1', component: `${P}:src/a.js`, message: 'file-level' },
    ]);
    expect(batch!.issues).toEqual([
      { key: 'k1', message: 'file-level' },
      { key: 'k2', line: 4, message: 'four' },
    ]);
  });
});

const b = (batchId: string, n: number): Batch => ({
  batchId,
  rule: 'S1',
  ruleKey: 'javascript:S1',
  file: 'src/a.js',
  issues: Array.from({ length: n }, (_, i) => ({ key: `${batchId}-${i}`, message: 'm' })),
});

describe('fallbackOrder', () => {
  it('puts the fewest issues first, ties by batch id', () => {
    const order = fallbackOrder([b('S9__z', 3), b('S1__b', 1), b('S1__a', 1), b('S2__m', 15)]);
    expect(order.map((x) => x.batchId)).toEqual(['S1__a', 'S1__b', 'S9__z', 'S2__m']);
  });

  it('does not mutate its input', () => {
    const input = [b('x', 2), b('y', 1)];
    fallbackOrder(input);
    expect(input.map((x) => x.batchId)).toEqual(['x', 'y']);
  });
});

describe('applyOrder', () => {
  const all = [b('a', 1), b('b', 2), b('c', 3)];

  it('reorders by the given ids', () => {
    expect(applyOrder(all, ['c', 'a', 'b']).map((x) => x.batchId)).toEqual(['c', 'a', 'b']);
  });

  it.each<[string, string[], RegExp]>([
    ['an unknown id', ['a', 'b', 'c', 'd'], /unknown batch: d/],
    ['a duplicate', ['a', 'a', 'b', 'c'], /twice: a/],
    ['a missing id', ['a', 'b'], /leaves out 1 batch\(es\): c/],
  ])('rejects %s', (_label, ids, error) => {
    expect(() => applyOrder(all, ids)).toThrow(error);
  });
});

describe('loadOrBuildBatches', () => {
  let dir: string;
  let file: string;
  const data: BatchesFile = {
    version: 1,
    createdAt: '2026-12-20T22:00:00.000Z',
    orderedBy: 'fallback',
    fallbackReason: 'test',
    ignoredIssues: 2,
    batches: [b('S1__a', 1)],
  };

  beforeEach(() => {
    dir = makeTempDir('cobbler batches ');
    file = path.join(dir, 'state', 'batches.json');
  });

  afterEach(() => removeDir(dir));

  it('builds and writes the file once, then reuses it without building again', async () => {
    const build = vi.fn(async () => data);
    const first = await loadOrBuildBatches(file, build);
    const second = await loadOrBuildBatches(file, build);

    expect(build).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ data, reused: false });
    expect(second).toEqual({ data, reused: true });
    expect(readBatchesFile(file)).toEqual(data);
  });

  it('stamps the shift runId and rebuilds a file of another shift', async () => {
    const build = vi.fn(async () => data);
    await loadOrBuildBatches(file, build);
    const first = await loadOrBuildBatches(file, build, { runId: 'shift-1' });
    const again = await loadOrBuildBatches(file, build, { runId: 'shift-1' });
    const next = await loadOrBuildBatches(file, build, { runId: 'shift-2' });

    expect([first.reused, again.reused, next.reused]).toEqual([false, true, false]);
    expect(build).toHaveBeenCalledTimes(3);
    expect(readBatchesFile(file)!.runId).toBe('shift-2');
    // `npm run scout` between shifts passes no runId and reuses whatever is there.
    expect((await loadOrBuildBatches(file, build)).reused).toBe(true);
  });

  it('rebuilds with refresh', async () => {
    const build = vi.fn(async () => data);
    await loadOrBuildBatches(file, build);
    expect((await loadOrBuildBatches(file, build, { refresh: true })).reused).toBe(false);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('writes nothing when the build fails', async () => {
    await expect(loadOrBuildBatches(file, async () => Promise.reject(new Error('offline')))).rejects.toThrow('offline');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('rejects a file in another format', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"batches": {}}');
    expect(() => readBatchesFile(file)).toThrow(/Unrecognised batches file format/);
  });

  it('summarizes counts, the order source and each batch', () => {
    const text = summarizeBatches(data, true);
    expect(text).toContain('Reused batches file');
    expect(text).toContain('1 batches, 1 issues under src/, 2 open issues outside it ignored');
    expect(text).toContain('Order: fallback (test)');
    expect(text).toMatch(/1\. S1__a\s+1 issues\s+src\/a\.js/);
  });
});
