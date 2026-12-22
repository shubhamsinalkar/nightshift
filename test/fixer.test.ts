import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { models } from '../src/config.ts';
import type { Git } from '../src/git.ts';
import {
  buildFixPrompt,
  createTirionFixer,
  FixerError,
  type FixRequest,
  FixerUnavailableError,
  type TirionFixerOptions,
} from '../src/steps/fix.ts';
import type { CallTirion, TirionRequest, TirionRun } from '../src/tirion.ts';
import { fixtureBatch, makeTargetRepo } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const HOUR = 3_600_000;
const batch = fixtureBatch('alpha', 2);
const request = (cwd: string): FixRequest => ({
  batchId: batch.batchId,
  rule: batch.rule,
  ruleKey: batch.ruleKey,
  file: batch.file,
  issues: batch.issues,
  cwd,
});

const ok: TirionRun = { exitCode: 0, classification: 'success', finalText: 'Done.', error: '', timedOut: false };
const failure = (error: string, exitCode = 1): TirionRun => ({ ...ok, exitCode, classification: 'error', finalText: '', error });

describe('buildFixPrompt', () => {
  it('names the rule, its description, each issue and the constraints', () => {
    const prompt = buildFixPrompt(request('x'), 'Prefer Number.isNaN.');
    expect(prompt).toContain('Rule javascript:S7773: Prefer Number.isNaN.');
    expect(prompt).toContain('- src/alpha.js line 1: issue 1\n- src/alpha.js line 2: issue 2');
    expect(prompt).toContain('Keep behavior identical for every input');
    expect(prompt).toContain('leave tests untouched');
    expect(prompt).toContain('Make no commits');
    expect(prompt).not.toContain('previous fix');
  });

  it('adds the counterexample, keeping values JSON would lose', () => {
    const counterexample = { expr: 'isNaN(x)', vars: { x: undefined, y: -0 }, before: Number.NaN, after: false };
    const prompt = buildFixPrompt({ ...request('x'), counterexample }, 'r');
    expect(prompt).toContain('This input must give the same result');
    expect(prompt).toContain('- variables: { x: undefined, y: -0 }');
    expect(prompt).toContain('- original result: NaN');
  });
});

describe('createTirionFixer', () => {
  let dir: string;
  let git: Git;
  let clock: number;
  let calls: TirionRequest[];
  let events: [string, unknown][];
  let sleeps: number[];

  beforeEach(async () => {
    dir = makeTempDir('cobbler fixer ');
    git = await makeTargetRepo(path.join(dir, 'target'));
    clock = 1_000_000;
    calls = [];
    events = [];
    sleeps = [];
  }, 30_000);

  afterEach(() => removeDir(dir));

  const edit = (text = '// fix\n') => fs.appendFileSync(path.join(git.cwd, batch.file), text);
  const source = () => fs.readFileSync(path.join(git.cwd, batch.file), 'utf8');
  const named = () => events.map(([event]) => event).filter((e) => e !== 'fixer.call');

  /** A Tirion that answers each call from `answers` in turn; 'edit' edits the file and succeeds. */
  const fixer = (answers: (TirionRun | 'edit')[], extra: Partial<TirionFixerOptions> = {}) => {
    const call: CallTirion = async (req) => {
      calls.push(req);
      const answer = answers.shift();
      if (!answer) throw new Error('unexpected Tirion call');
      if (answer !== 'edit') return answer;
      edit();
      return ok;
    };
    return createTirionFixer({
      logger: {
        log: (level, event, fields) => {
          events.push([event, fields?.data]);
          return { ts: '', runId: 't', pid: 1, event, level };
        },
      },
      describeRule: async () => 'rule text',
      pidFile: path.join(dir, 'pid.json'),
      call,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      ...extra,
    });
  };

  it('calls the primary profile once and returns its model', async () => {
    const result = await fixer(['edit'])(request(git.cwd));
    expect(result).toEqual({ model: models.fixer.model });
    expect(calls).toMatchObject([{ cwd: git.cwd, ...models.fixer }]);
    expect(calls[0]!.prompt).toContain('rule text');
    expect(named()).toEqual([]);
  }, 30_000);

  it('switches to the backup on a limit, without the partial edit, and remembers it', async () => {
    const answers = [failure('weekly limit reached, resets in 2h'), ok, ok];
    const fix = fixer([], {
      call: async (req) => {
        calls.push(req);
        const answer = answers.shift()!;
        edit(answer === ok ? `// by ${req.profile}\n` : '// half done\n');
        return answer;
      },
    });

    expect(await fix(request(git.cwd))).toEqual({ model: models.fixerBackup.model });
    expect(source()).toContain('// by google');
    expect(source()).not.toContain('half done');
    expect(named()).toEqual(['fixer.limit', 'fixer.fallback']);

    await git.discardChanges();
    calls = [];
    await fix(request(git.cwd)); // the primary is still limited: no call wasted on it
    expect(calls.map((c) => c.profile)).toEqual(['google']);
  }, 30_000);

  it('sleeps until the earliest reset when both are limited, then tries again', async () => {
    const fix = fixer([failure('weekly limit reached, resets in 2h'), failure('exceeded your current quota'), 'edit']);
    expect(await fix(request(git.cwd))).toEqual({ model: models.fixerBackup.model });
    expect(sleeps).toEqual([HOUR / 2]); // the backup named no time: 30 minutes
    expect(named()).toEqual(['fixer.limit', 'fixer.fallback', 'fixer.limit', 'fixer.sleep', 'fixer.fallback']);
  }, 30_000);

  it('looks again after 5 minutes when neither profile can be reached', async () => {
    const lost = failure('connection lost', 75);
    await fixer([lost, lost, lost, lost, lost, lost, lost, lost, 'edit'])(request(git.cwd));
    // The primary is free again 5 minutes after it was blocked; the backup's 3 retries used 3 of them.
    expect(sleeps.at(-1)).toBe(2 * 60_000);
    expect(named()).toContain('fixer.sleep');
  }, 30_000);

  it('never waits past the deadline', async () => {
    const fix = fixer([failure('out of quota'), failure('high demand')], { deadline: 1_000_000 + 60_000 });
    await expect(fix(request(git.cwd))).rejects.toBeInstanceOf(FixerUnavailableError);
    expect(sleeps).toEqual([60_000]);
    expect(calls).toHaveLength(2);
  }, 30_000);

  it('repeats a call that lost the connection, 60 s apart, at most 3 times', async () => {
    const lost = failure('connection lost', 75);
    await fixer([lost, lost, 'edit'])(request(git.cwd));
    expect(sleeps).toEqual([60_000, 60_000]);
    expect(calls.map((c) => c.profile)).toEqual(['claude-plan', 'claude-plan', 'claude-plan']);

    await git.discardChanges();
    calls = [];
    sleeps = [];
    expect(await fixer([lost, lost, lost, lost, 'edit'])(request(git.cwd))).toEqual({ model: models.fixerBackup.model });
    expect(calls).toHaveLength(5);
    expect(sleeps).toEqual([60_000, 60_000, 60_000]);
  }, 30_000);

  it('throws on a failure of the primary that is neither a limit nor the connection', async () => {
    await expect(fixer([failure('invalid model')])(request(git.cwd))).rejects.toThrow(FixerError);
    expect(calls).toHaveLength(1);
  }, 30_000);

  it('does not let a broken backup fail a batch that waits for the primary', async () => {
    const fix = fixer([failure('out of quota'), failure('google is not configured'), 'edit']);
    expect(await fix(request(git.cwd))).toEqual({ model: models.fixer.model });
    expect(named()).toEqual(['fixer.limit', 'fixer.fallback', 'fixer.error', 'fixer.sleep']);
  }, 30_000);

  it('undoes a commit Tirion made and keeps its edit for Cobbler to commit', async () => {
    const head = await git.out(['rev-parse', 'HEAD']);
    const fix = fixer([], {
      call: async () => {
        edit();
        await git.raw(['commit', '-am', 'by tirion']);
        return ok;
      },
    });
    await fix(request(git.cwd));
    expect(await git.out(['rev-parse', 'HEAD'])).toBe(head);
    expect(await git.out(['status', '--porcelain'])).toContain('src/alpha.js');
  }, 30_000);

  it('asks with the rule key alone when the description cannot be fetched', async () => {
    const describeRule = vi.fn(async () => Promise.reject(new Error('offline')));
    await fixer(['edit'], { describeRule })(request(git.cwd));
    expect(calls[0]!.prompt).toContain('Rule javascript:S7773: javascript:S7773');
  }, 30_000);
});
