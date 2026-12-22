import { describe, expect, it } from 'vitest';
import { classifyRun, parseResetsIn, parseTirionResult, tirionArgs, type TirionRun } from '../src/tirion.ts';

const HOUR = 3_600_000;
const MINUTE = 60_000;

const run = (patch: Partial<TirionRun> = {}): TirionRun => ({
  exitCode: 1,
  classification: 'error',
  finalText: '',
  error: '',
  timedOut: false,
  ...patch,
});

describe('tirionArgs', () => {
  it('builds the headless call of the spec, each value a separate argument', () => {
    const args = tirionArgs({ prompt: 'Fix it', cwd: 'C:\\a b\\work\\expr-eval', profile: 'claude-plan', model: 'm' });
    expect(args).toEqual([
      '--prompt',
      'Fix it',
      '--format',
      'result-json',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--timeout',
      '900',
      '--cd',
      'C:\\a b\\work\\expr-eval',
      '--build-provider-profile',
      'claude-plan',
      '--build-base-model',
      'm',
    ]);
  });
});

describe('parseTirionResult', () => {
  it('reads classification, final text and token usage from the JSON result', () => {
    const stdout = JSON.stringify({
      schema_version: 1,
      exit_code: 0,
      exit_classification: 'success',
      final_text: 'Done.',
      usage: { session: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 4, pricing: [] } },
    });
    expect(parseTirionResult({ code: 0, stdout: `${stdout}\n`, stderr: 'tool: read_slice' })).toEqual({
      exitCode: 0,
      classification: 'success',
      finalText: 'Done.',
      error: '',
      usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 },
      timedOut: false,
    });
  });

  it('keeps a structured error as text', () => {
    const stdout = JSON.stringify({ exit_classification: 'error', error: { message: 'weekly limit reached' } });
    expect(parseTirionResult({ code: 1, stdout, stderr: '' }).error).toContain('weekly limit reached');
  });

  it('falls back to stderr when there is no JSON result', () => {
    const parsed = parseTirionResult({ code: 1, stdout: 'null', stderr: 'error: at capacity', timedOut: true });
    expect(parsed).toMatchObject({ exitCode: 1, error: 'error: at capacity', timedOut: true });
    expect(parsed).not.toHaveProperty('classification');
  });
});

describe('parseResetsIn', () => {
  it.each<[string, number | undefined]>([
    ['Claude AI weekly limit reached · resets in 3h 20m', 3 * HOUR + 20 * MINUTE],
    ['out of quota, resets in 45 minutes.', 45 * MINUTE],
    ['Resets in 1 hour and 5 mins', HOUR + 5 * MINUTE],
    ['resets in 2d4h', 52 * HOUR],
    ['resets in 90s', 90_000],
    ['resets in a while', undefined],
    ['resets in 5 batches', undefined],
    ['weekly limit reached', undefined],
  ])('%s', (text, expected) => {
    expect(parseResetsIn(text)).toBe(expected);
  });
});

describe('classifyRun: limit detection', () => {
  it.each([
    'API Error: 429 out of quota for this model',
    'Claude AI weekly limit reached',
    'Extra usage limit reached · contact your admin',
    'The model is currently at capacity',
    'You exceeded your current quota, please check your plan and billing details.',
    'This model is currently experiencing high demand. Please try again later.',
  ])('reads "%s" as a limit, from the error or the final text', (text) => {
    expect(classifyRun(run({ error: text }), false).kind).toBe('limit');
    expect(classifyRun(run({ finalText: text }), false).kind).toBe('limit');
  });

  it('keeps the reset time', () => {
    expect(classifyRun(run({ error: 'weekly limit reached, resets in 2h' }), false)).toEqual({
      kind: 'limit',
      detail: 'weekly limit reached',
      resetsInMs: 2 * HOUR,
    });
  });

  it('reads a successful reply that only names a limit, with no edit, as a limit', () => {
    const reply = run({ exitCode: 0, classification: 'success', finalText: 'Weekly limit reached' });
    expect(classifyRun(reply, false).kind).toBe('limit');
    expect(classifyRun(reply, true).kind).toBe('done');
  });

  it('reads an expired --timeout as a limit', () => {
    expect(classifyRun(run({ exitCode: 143, classification: 'cancelled' }), false)).toEqual({
      kind: 'limit',
      detail: 'timed out',
    });
    expect(classifyRun(run({ timedOut: true, classification: undefined }), true).kind).toBe('limit');
  });

  it('reads a run that gave up reconnecting as a lost connection', () => {
    const error = "provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 24s; try again";
    expect(classifyRun(run({ classification: 'failure', error }), false).kind).toBe('connection');
  });

  it('tells lost connections, other failures and clean runs apart', () => {
    expect(classifyRun(run({ exitCode: 75, classification: 'connection_lost' }), false).kind).toBe('connection');
    expect(classifyRun(run({ exitCode: 75, classification: 'cancelled' }), false).kind).toBe('connection');
    expect(classifyRun(run({ error: 'permission denied' }), true)).toEqual({
      kind: 'failed',
      detail: 'exit 1 error: permission denied',
    });
    expect(classifyRun(run({ exitCode: 0, classification: 'success' }), false).kind).toBe('done');
  });
});
