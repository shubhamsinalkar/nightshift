import { describe, expect, it, vi } from 'vitest';
import { buildBatchesFile } from '../src/plan.ts';
import { componentPath, type FetchFn, SonarClient, type SonarIssue } from '../src/sonar.ts';

const P = 'shubhamsinalkar_expr-eval';

const issue = (key: string, file: string, rule = 'javascript:S7773'): SonarIssue => ({
  key,
  rule,
  component: `${P}:${file}`,
  line: 1,
  message: 'm',
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('componentPath', () => {
  it('strips the project key prefix', () => {
    expect(componentPath(`${P}:src/functions.js`)).toBe('src/functions.js');
    expect(componentPath('other:src/a.js', 'other')).toBe('src/a.js');
    expect(componentPath('src/a.js')).toBe('src/a.js');
  });
});

describe('SonarClient.openIssues', () => {
  it('asks for open issues of the project and pages until the total is reached', async () => {
    const urls: string[] = [];
    const fetchFn = vi.fn<FetchFn>(async (url) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get('p'));
      const issues = page === 1 ? [issue('a', 'src/a.js'), issue('b', 'src/b.js')] : [issue('c', 'src/c.js')];
      return json({ paging: { pageIndex: page, pageSize: 2, total: 3 }, issues });
    });
    const client = new SonarClient({ fetchFn, baseUrl: 'https://sonar.example/' });

    expect((await client.openIssues()).map((i) => i.key)).toEqual(['a', 'b', 'c']);
    expect(urls).toHaveLength(2);
    const first = new URL(urls[0]!);
    expect(first.origin + first.pathname).toBe('https://sonar.example/api/issues/search');
    expect(Object.fromEntries(first.searchParams)).toEqual({
      componentKeys: P,
      resolved: 'false',
      ps: '500',
      p: '1',
    });
  });

  it('stops on an empty page', async () => {
    const fetchFn = vi.fn<FetchFn>(async () => json({ paging: { pageIndex: 1, pageSize: 500, total: 99 }, issues: [] }));
    expect(await new SonarClient({ fetchFn }).openIssues()).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('sends the token as a bearer header only when given', async () => {
    const fetchFn = vi.fn<FetchFn>(async () => json({ paging: { pageIndex: 1, pageSize: 500, total: 0 }, issues: [] }));
    await new SonarClient({ fetchFn }).openIssues();
    await new SonarClient({ fetchFn, token: 't0k' }).openIssues();
    const headers = fetchFn.mock.calls.map((c) => (c[1]?.headers ?? {}) as Record<string, string>);
    expect(headers[0]).not.toHaveProperty('Authorization');
    expect(headers[1]).toMatchObject({ Authorization: 'Bearer t0k' });
  });

  it('throws with the status on an HTTP error', async () => {
    const fetchFn = vi.fn<FetchFn>(async () => new Response('nope', { status: 503 }));
    await expect(new SonarClient({ fetchFn }).openIssues()).rejects.toThrow(/answered 503: nope/);
  });
});

describe('buildBatchesFile', () => {
  const sonar = {
    projectKey: P,
    openIssues: async () => [
      issue('a1', 'src/a.js'),
      issue('a2', 'src/a.js'),
      issue('b1', 'src/b.js'),
      issue('t1', 'test/a.js'),
      issue('p1', 'package.json', 'text:S8564'),
    ],
  };
  const now = () => new Date('2026-12-20T22:00:00.000Z');

  it('groups, orders with the fallback and counts ignored issues', async () => {
    const { data, calls } = await buildBatchesFile({ sonar, ask: undefined, now });
    expect(calls).toBe(0);
    expect(data).toMatchObject({
      version: 1,
      createdAt: '2026-12-20T22:00:00.000Z',
      orderedBy: 'fallback',
      ignoredIssues: 2,
    });
    expect(data.batches.map((b) => b.batchId)).toEqual(['S7773__b', 'S7773__a']);
  });

  it("records the Scout's order and makes one call", async () => {
    const ask = vi.fn(async () => ({ order: ['S7773__a', 'S7773__b'] }));
    const { data, calls } = await buildBatchesFile({ sonar, ask, now });
    expect(calls).toBe(1);
    expect(data.orderedBy).toBe('scout');
    expect(data).not.toHaveProperty('fallbackReason');
    expect(data.batches.map((b) => b.batchId)).toEqual(['S7773__a', 'S7773__b']);
  });
});
