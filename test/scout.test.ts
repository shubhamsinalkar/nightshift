import { OmegaStructuredOutputError } from '@future-agi/omega-core';
import { describe, expect, it, vi } from 'vitest';
import {
  buildOrderPrompt,
  logCalls,
  orderBatches,
  orderSchema,
  parseOrderAnswer,
  type ScoutAsk,
} from '../src/agents/scout.ts';
import type { Batch } from '../src/batches.ts';

const b = (batchId: string, n: number, message = 'Prefer `Number.isNaN` over `isNaN`.'): Batch => ({
  batchId,
  rule: batchId.split('__')[0]!,
  ruleKey: `javascript:${batchId.split('__')[0]!}`,
  file: 'src/functions.js',
  issueKeys: Array.from({ length: n }, (_, i) => `${batchId}-${i}`),
  issues: Array.from({ length: n }, (_, i) => ({ key: `${batchId}-${i}`, line: i + 1, message })),
});

const batches = [b('S7773__functions', 5), b('S6534__functions__p1', 15), b('S1523__expression', 1)];
const ids = (list: Batch[]) => list.map((x) => x.batchId);

describe('orderBatches', () => {
  it("uses the Scout's order when it names every batch once", async () => {
    const ask = vi.fn<ScoutAsk>(async () => ({
      order: ['S6534__functions__p1', 'S1523__expression', 'S7773__functions'],
    }));
    const result = await orderBatches(batches, ask);
    expect(result).toMatchObject({ orderedBy: 'scout', calls: 1 });
    expect(result).not.toHaveProperty('fallbackReason');
    expect(ids(result.batches)).toEqual(['S6534__functions__p1', 'S1523__expression', 'S7773__functions']);
    expect(ask).toHaveBeenCalledWith(buildOrderPrompt(batches), orderSchema(batches));
  });

  it.each<[string, ScoutAsk, RegExp]>([
    ['the call throws (Groq refuses)', async () => Promise.reject(new Error('429 rate limit')), /429 rate limit/],
    ['the answer is not an object', async () => ['a'], /not a JSON object/],
    ['the answer has no order', async () => ({ ranking: [] }), /no "order" array/],
    ['the order leaves a batch out', async () => ({ order: ['S7773__functions'] }), /leaves out 2/],
    ['the order invents a batch', async () => ({ order: [...ids(batches), 'S0__x'] }), /unknown batch: S0__x/],
  ])('falls back to fewest issues first when %s', async (_label, ask, reason) => {
    const result = await orderBatches(batches, ask);
    expect(result.orderedBy).toBe('fallback');
    expect(result.calls).toBe(1);
    expect(result.fallbackReason).toMatch(/^Scout failed: /);
    expect(result.fallbackReason).toMatch(reason);
    expect(ids(result.batches)).toEqual(['S1523__expression', 'S7773__functions', 'S6534__functions__p1']);
  });

  it('falls back without a call when there is no Scout', async () => {
    const result = await orderBatches(batches, undefined);
    expect(result).toMatchObject({ orderedBy: 'fallback', calls: 0, fallbackReason: expect.stringMatching(/GROQ_API_KEY/) });
    expect(ids(result.batches)).toEqual(['S1523__expression', 'S7773__functions', 'S6534__functions__p1']);
  });

  it('makes no call for zero or one batch', async () => {
    const ask = vi.fn<ScoutAsk>();
    expect((await orderBatches([], ask)).calls).toBe(0);
    expect(ids((await orderBatches([batches[0]!], ask)).batches)).toEqual(['S7773__functions']);
    expect(ask).not.toHaveBeenCalled();
  });

  it('caps the length of a fallback reason', async () => {
    const result = await orderBatches(batches, async () => Promise.reject(new Error('x'.repeat(1000))));
    expect(result.fallbackReason!.length).toBeLessThanOrEqual(300);
  });
});

describe('logCalls', () => {
  const unusable = Object.create(OmegaStructuredOutputError.prototype) as Error;

  it.each<[string, ScoutAsk, string, string]>([
    ['an answer', async () => ({}), 'info', 'ok'],
    ['an answer that misses the schema', async () => Promise.reject(unusable), 'info', 'ok'],
    ['a refusal', async () => Promise.reject(new Error('429')), 'warn', 'refused'],
  ])('logs one agent.call for %s', async (_label, ask, level, result) => {
    const log = vi.fn();
    await logCalls(ask, { log }, { batch: 'b', step: 'triage' })('p', {}).catch(() => undefined);
    expect(log.mock.calls).toEqual([
      [level, 'agent.call', { batch: 'b', step: 'triage', data: { agent: 'scout', model: 'groq:openai/gpt-oss-20b', result } }],
    ]);
  });

  it('passes the answer and the error through', async () => {
    const logger = { log: vi.fn() };
    expect(await logCalls(async () => 7, logger)('p', {})).toBe(7);
    await expect(logCalls(async () => Promise.reject(new Error('boom')), logger)('p', {})).rejects.toThrow('boom');
  });
});

describe('buildOrderPrompt', () => {
  it('lists each batch on one line with rule, file, count and at most two distinct messages', () => {
    const mixed: Batch = {
      ...b('S1__a', 3),
      issues: [
        { key: '1', message: 'one' },
        { key: '2', message: 'one' },
        { key: '3', message: 'two' },
        { key: '4', message: 'three' },
      ],
    };
    const prompt = buildOrderPrompt([mixed]);
    expect(prompt).toBe('Batches (1):\n- S1__a | rule javascript:S1 | src/functions.js | 3 issues | one / two');
  });

  it('truncates long messages to keep the call small', () => {
    const prompt = buildOrderPrompt([b('S1__a', 1, 'y'.repeat(500))]);
    expect(prompt.length).toBeLessThan(250);
    expect(prompt).toContain('…');
  });
});

describe('parseOrderAnswer / orderSchema', () => {
  it('accepts { order: string[] } only', () => {
    expect(parseOrderAnswer({ order: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(() => parseOrderAnswer(null)).toThrow();
    expect(() => parseOrderAnswer({ order: [1] })).toThrow();
  });

  it('restricts the answer to the known ids, each batch once', () => {
    expect(orderSchema(batches)).toMatchObject({
      required: ['order'],
      properties: { order: { items: { enum: ids(batches) }, minItems: 3, maxItems: 3 } },
    });
  });
});
