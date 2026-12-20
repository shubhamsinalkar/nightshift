import { describe, expect, it, vi } from 'vitest';
import {
  buildTriagePrompt,
  codeAround,
  parseTriageAnswer,
  plainRuleText,
  type ScoutAsk,
  triageBatch,
  type TriageInput,
  triageSchema,
} from '../src/agents/scout.ts';
import { type FetchFn, SonarClient } from '../src/sonar.ts';
import { fixtureBatch } from './fixtures/target.ts';

const batch = fixtureBatch('alpha', 2);
const source = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join('\r\n');
const input: TriageInput = { batch, ruleText: 'Prefer Number.isNaN.', source };
const tag = (issueKey: string, verdict = 'fix') => ({ issueKey, verdict, reason: 'because' });

describe('codeAround', () => {
  it('returns the numbered lines around the issue, clipped to the file', () => {
    expect(codeAround(source, 2, 1).split('\n')).toEqual(['     1| line1', '>    2| line2', '     3| line3']);
    expect(codeAround(source, 20, 5).split('\n')).toHaveLength(6);
  });

  it('cuts long lines and handles file-level issues', () => {
    expect(codeAround('x'.repeat(500), 1, 0).length).toBeLessThan(180);
    expect(codeAround(source, undefined, 5)).toBe('(file-level issue)');
  });
});

describe('plainRuleText', () => {
  it('strips tags, decodes entities and shortens', () => {
    expect(plainRuleText('<p>Use <code>a &lt; b</code> &amp; more</p>')).toBe('Use a < b & more');
    expect(plainRuleText('y'.repeat(2000))).toHaveLength(800);
  });
});

describe('buildTriagePrompt', () => {
  it('names the rule, the file and each issue with its code', () => {
    const prompt = buildTriagePrompt(input);
    expect(prompt).toContain('Rule javascript:S7773: Prefer Number.isNaN.');
    expect(prompt).toContain('File: src/alpha.js');
    expect(prompt).toContain('Issue alpha-2 (line 2): issue 2');
    expect(prompt).toContain('     7| line7');
  });

  it('stays within the size limit for a large batch', () => {
    const big = fixtureBatch('alpha', 15);
    const long = Array.from({ length: 40 }, () => 'z'.repeat(160)).join('\n');
    expect(buildTriagePrompt({ ...input, batch: big, source: long }).length).toBeLessThanOrEqual(12_000);
  });
});

describe('parseTriageAnswer', () => {
  it('returns the tags in batch order', () => {
    const tags = parseTriageAnswer({ tags: [tag('alpha-2', 'skip'), tag('alpha-1')] }, batch);
    expect(tags.map((t) => [t.issueKey, t.verdict])).toEqual([
      ['alpha-1', 'fix'],
      ['alpha-2', 'skip'],
    ]);
  });

  it.each<[string, unknown, RegExp]>([
    ['no tags', {}, /no "tags" array/],
    ['an unknown issue', { tags: [tag('zzz')] }, /unknown issue: zzz/],
    ['a bad verdict', { tags: [tag('alpha-1', 'maybe')] }, /Bad verdict/],
    ['a duplicate', { tags: [tag('alpha-1'), tag('alpha-1')] }, /twice/],
    ['a missing issue', { tags: [tag('alpha-1')] }, /left out 1/],
  ])('rejects %s', (_label, answer, error) => {
    expect(() => parseTriageAnswer(answer, batch)).toThrow(error);
  });
});

describe('triageBatch', () => {
  it("uses the Scout's tags with one call", async () => {
    const ask = vi.fn<ScoutAsk>(async () => ({ tags: [tag('alpha-1'), tag('alpha-2', 'likely_false_positive')] }));
    const result = await triageBatch(async () => input, batch, ask);
    expect(result).toMatchObject({ source: 'scout', calls: 1 });
    expect(result.tags[1]!.verdict).toBe('likely_false_positive');
    expect(ask).toHaveBeenCalledWith(buildTriagePrompt(input), triageSchema(batch));
  });

  it.each<[string, () => Promise<TriageInput>, ScoutAsk | undefined, number]>([
    ['there is no Scout', async () => input, undefined, 0],
    ['the context cannot be loaded', async () => Promise.reject(new Error('offline')), async () => ({}), 0],
    ['the Scout call fails', async () => input, async () => Promise.reject(new Error('429')), 1],
    ['the answer is invalid', async () => input, async () => ({}), 1],
  ])('tags every issue fix when %s', async (_label, load, ask, calls) => {
    const result = await triageBatch(load, batch, ask);
    expect(result).toMatchObject({ source: 'fallback', calls });
    expect(result.tags.map((t) => t.verdict)).toEqual(['fix', 'fix']);
  });
});

describe('SonarClient.rule', () => {
  const answering = (rule: object) =>
    vi.fn<FetchFn>(async () => new Response(JSON.stringify({ rule }), { status: 200 }));

  it('asks with the organization and returns name and HTML', async () => {
    const fetchFn = answering({ key: 'javascript:S1', name: 'N', htmlDesc: '<p>d</p>' });
    expect(await new SonarClient({ fetchFn }).rule('javascript:S1')).toEqual({ key: 'javascript:S1', name: 'N', html: '<p>d</p>' });
    const url = new URL(fetchFn.mock.calls[0]![0]);
    expect(url.pathname).toBe('/api/rules/show');
    expect(url.searchParams.get('organization')).toBe('shubhamsinalkar');
  });

  it('falls back to description sections, then to nothing', async () => {
    const sections = answering({ name: 'N', descriptionSections: [{ content: 'a' }, { content: 'b' }] });
    expect((await new SonarClient({ fetchFn: sections }).rule('r')).html).toBe('a\nb');
    expect(await new SonarClient({ fetchFn: answering({ name: 'N' }) }).rule('r')).toEqual({ key: 'r', name: 'N', html: '' });
  });
});
