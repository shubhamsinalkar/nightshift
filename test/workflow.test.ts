import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TriageResult } from '../src/agents/scout.ts';
import { type Batch, issueKeys } from '../src/batches.ts';
import { CheckpointStore } from '../src/checkpoints.ts';
import type { Git } from '../src/git.ts';
import { Ledger } from '../src/ledger.ts';
import { Logger, readLog } from '../src/log.ts';
import type { CheckResult, DiffChecker } from '../src/steps/check.ts';
import { createStubFixer, type Fixer, FixerUnavailableError } from '../src/steps/fix.ts';
import { stubVerifier } from '../src/steps/verify.ts';
import {
  type BatchDeps,
  branchName,
  checkStep,
  commitMessage,
  fixStep,
  isFixCommit,
  runBatch,
  stepToResume,
  triageStep,
} from '../src/workflow.ts';
import { fixtureBatch, makeTargetRepo } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const counterexample = { expr: 'isNaN(x)', vars: { x: 'abc' }, before: true, after: false };
const allFix = (batch: Batch): TriageResult => ({
  tags: issueKeys(batch).map((issueKey) => ({ issueKey, verdict: 'fix' as const, reason: 'r' })),
  source: 'fallback',
  calls: 0,
});

describe('batch workflow', () => {
  let dir: string;
  let git: Git;
  let deps: BatchDeps;
  let logFile: string;
  let fixer: ReturnType<typeof vi.fn<Fixer>>;
  const batch = fixtureBatch('alpha', 2);

  beforeEach(async () => {
    dir = makeTempDir('cobbler wf ');
    git = await makeTargetRepo(path.join(dir, 'target'));
    logFile = path.join(dir, 'log.jsonl');
    fixer = vi.fn<Fixer>(createStubFixer());
    deps = {
      ledger: new Ledger(path.join(dir, 'state', 'ledger.json')),
      logger: new Logger({ file: logFile, runId: 't' }),
      git,
      baseBranch: 'master',
      triage: vi.fn(async (b: Batch) => allFix(b)),
      fixer,
      checker: vi.fn<DiffChecker>(async () => ({ inputs: 2000, differences: 0 })),
      verifier: stubVerifier,
      checkpoints: new CheckpointStore(path.join(dir, 'state', 'checkpoints')),
    };
    deps.ledger.plan([batch]);
  }, 30_000);

  afterEach(() => removeDir(dir));

  const fixCommits = async () => git.commitsSince('master', branchName(batch.batchId));

  it('runs triage -> fix -> check -> verify -> record and keeps the batch with one commit', async () => {
    const entry = await runBatch(batch, deps);
    expect(entry).toMatchObject({ status: 'kept', attempts: 1, model: 'stub', inputs: 2000 });
    expect(entry.history.map((h) => h.status)).toEqual(['planned', 'branched', 'fixed', 'checked', 'kept']);
    expect(await fixCommits()).toEqual(['fix(S7773): 2 issues in src/alpha.js [cobbler S7773__alpha]']);
    expect(fs.existsSync(deps.checkpoints.file(batch.batchId))).toBe(false);
    const steps = readLog(logFile).filter((l) => l.event === 'step.start').map((l) => l.step);
    expect(steps).toEqual(['triage', 'fix', 'check', 'verify', 'record']);
    expect(readLog(logFile).at(-2)).toMatchObject({ event: 'batch.end', data: { status: 'kept' } });
  }, 30_000);

  it('only stages tracked files under src/', async () => {
    fixer.mockImplementation(async (req) => {
      fs.appendFileSync(path.join(req.cwd, 'src/alpha.js'), '// fix\n');
      fs.appendFileSync(path.join(req.cwd, 'test/alpha.js'), '// test edit\n');
      fs.writeFileSync(path.join(req.cwd, 'src/new.js'), 'untracked\n');
      return { model: 'm' };
    });
    await triageStep(batch, deps);
    await fixStep(batch, deps);
    expect((await git.out(['show', '--name-only', '--format=', branchName(batch.batchId)])).split('\n')).toEqual(['src/alpha.js']);
  }, 30_000);

  it('drops what the Fixer left uncommitted, so later steps see only the commit', async () => {
    fixer.mockImplementation(async (req) => {
      fs.appendFileSync(path.join(req.cwd, 'src/alpha.js'), '// fix\n');
      fs.appendFileSync(path.join(req.cwd, 'test/alpha.js'), '// test edit\n');
      fs.writeFileSync(path.join(req.cwd, 'src/new.js'), 'untracked\n');
      return { model: 'm' };
    });
    await triageStep(batch, deps);
    await fixStep(batch, deps);
    expect(await git.out(['status', '--porcelain'])).toBe('');
  }, 30_000);

  it('leaves the batch in progress when no Fixer is available, and resumes it later', async () => {
    fixer.mockImplementationOnce(async () => {
      throw new FixerUnavailableError(0);
    });
    await expect(runBatch(batch, deps)).rejects.toBeInstanceOf(FixerUnavailableError);
    expect(deps.ledger.get(batch.batchId)!.status).toBe('branched');

    expect((await runBatch(batch, deps)).status).toBe('kept');
    expect(await fixCommits()).toHaveLength(1);
  }, 30_000);

  it('is idempotent: a second fix step makes no Fixer call and no second commit', async () => {
    await triageStep(batch, deps);
    await fixStep(batch, deps);
    const again = await fixStep(batch, deps);
    expect(again.note).toBe('already fixed');
    expect(fixer).toHaveBeenCalledTimes(1);
    expect(await fixCommits()).toHaveLength(1);
  }, 30_000);

  it('skips the Fixer when the commit exists but the ledger missed it (crash after commit)', async () => {
    await triageStep(batch, deps);
    await git.freshBranch(branchName(batch.batchId), 'master');
    deps.ledger.transition(batch.batchId, 'branched');
    fs.appendFileSync(path.join(git.cwd, batch.file), '// fix\n');
    await git.stageTracked('src');
    await git.commit(commitMessage(deps.ledger.get(batch.batchId)!, 2, false));

    const result = await fixStep(batch, deps);
    expect(result).toMatchObject({ status: 'fixed', note: 'commit exists, Fixer skipped' });
    expect(fixer).not.toHaveBeenCalled();
    expect(await fixCommits()).toHaveLength(1);
  }, 30_000);

  it('redoes the fix when a crash left the branch without a commit', async () => {
    await triageStep(batch, deps);
    await git.freshBranch(branchName(batch.batchId), 'master');
    deps.ledger.transition(batch.batchId, 'branched');
    fs.appendFileSync(path.join(git.cwd, batch.file), '// half-written edit\n');

    await fixStep(batch, deps);
    expect(fixer).toHaveBeenCalledTimes(1);
    const content = await git.out(['show', `${branchName(batch.batchId)}:${batch.file}`]);
    expect(content).not.toContain('half-written');
    expect(await fixCommits()).toHaveLength(1);
  }, 30_000);

  it('calls the Fixer again in the end-of-shift retry, despite the first pass commit', async () => {
    deps.verifier = async () => ({ status: 'rejected', reason: 'tests' });
    await runBatch(batch, deps);
    deps.ledger.retry(batch.batchId);
    deps.verifier = stubVerifier;

    const entry = await runBatch(batch, deps);
    expect(entry).toMatchObject({ status: 'kept', attempts: 1, retried: true });
    expect(fixer).toHaveBeenCalledTimes(2);
    expect(await fixCommits()).toEqual(['fix(S7773): 2 issues in src/alpha.js [cobbler S7773__alpha] (second pass)']);
  }, 30_000);

  it('rejects an empty diff with reason no-change', async () => {
    fixer.mockImplementation(async () => ({ model: 'm' }));
    const entry = await runBatch(batch, deps);
    expect(entry).toMatchObject({ status: 'rejected', reason: 'no-change' });
  }, 30_000);

  it('skips a batch with no issue tagged fix and creates no branch', async () => {
    deps.triage = async (b) => ({
      tags: issueKeys(b).map((issueKey) => ({ issueKey, verdict: 'likely_false_positive' as const, reason: 'intentional' })),
      source: 'scout',
      calls: 1,
    });
    const entry = await runBatch(batch, deps);
    expect(entry).toMatchObject({ status: 'skipped', reason: 'no-fix' });
    expect(fixer).not.toHaveBeenCalled();
    expect(await git.branchExists(branchName(batch.batchId))).toBe(false);
  }, 30_000);

  it('triages once and stores the tags', async () => {
    await triageStep(batch, deps);
    await triageStep(batch, deps);
    expect(deps.triage).toHaveBeenCalledTimes(1);
    expect(deps.ledger.get(batch.batchId)!.triage).toHaveLength(2);
  }, 30_000);

  it('fixes once more after a counterexample, with the counterexample in the request', async () => {
    const results: CheckResult[] = [{ inputs: 2000, differences: 3, counterexample }, { inputs: 2000, differences: 0 }];
    deps.checker = vi.fn<DiffChecker>(async () => results.shift()!);
    const entry = await runBatch(batch, deps);
    expect(entry.status).toBe('kept');
    expect(fixer).toHaveBeenCalledTimes(2);
    expect(fixer.mock.calls[1]![0].counterexample).toEqual(counterexample);
    expect(entry.attempts).toBe(2);
    expect(await fixCommits()).toEqual(['fix(S7773): 2 issues in src/alpha.js [cobbler S7773__alpha] (attempt 2)']);
    expect(readLog(logFile).filter((l) => l.event === 'check.counterexample')).toHaveLength(1);
  }, 30_000);

  it('rejects with behavior-change on a second counterexample, branch left unpushed', async () => {
    const second = { ...counterexample, vars: { x: '12' } };
    const results: CheckResult[] = [
      { inputs: 2000, differences: 3, counterexample },
      { inputs: 2000, differences: 1, counterexample: second },
    ];
    deps.checker = async () => results.shift()!;
    const verifier = vi.fn(stubVerifier);
    deps.verifier = verifier;
    const entry = await runBatch(batch, deps);
    expect(entry).toMatchObject({ status: 'rejected', reason: 'behavior-change', counterexample: second });
    expect(verifier).not.toHaveBeenCalled();
  }, 30_000);

  it('redoes the second fix when a crash interrupted it, without checking first', async () => {
    await triageStep(batch, deps);
    await fixStep(batch, deps);
    deps.ledger.update(batch.batchId, { counterexample });
    await git.freshBranch(branchName(batch.batchId), 'master'); // the crash: branch reset, no retry commit yet
    const checker = vi.fn<DiffChecker>(async () => ({ inputs: 2000, differences: 0 }));
    deps.checker = checker;

    const result = await checkStep(batch, deps);
    expect(result.status).toBe('checked');
    expect(checker).toHaveBeenCalledTimes(1);
    expect(fixer.mock.calls.at(-1)![0].counterexample).toEqual(counterexample);
    expect((await fixCommits())[0]).toMatch(/\(attempt 2\)$/);
  }, 30_000);

  it('resumes from the saved checkpoint after a failed step, without re-running finished steps', async () => {
    fixer.mockImplementationOnce(async () => {
      throw new Error('process died');
    });
    await expect(runBatch(batch, deps)).rejects.toThrow(/failed at fix: .*process died/);
    const saved = deps.checkpoints.load<Parameters<typeof stepToResume>[0]>(batch.batchId);
    expect(saved && stepToResume(saved.checkpoint)).toBe('fix');

    const entry = await runBatch(batch, deps);
    expect(entry.status).toBe('kept');
    expect(deps.triage).toHaveBeenCalledTimes(1);
    const triageRuns = readLog(logFile).filter((l) => l.event === 'step.start' && l.step === 'triage');
    expect(triageRuns).toHaveLength(1);
    expect(await fixCommits()).toHaveLength(1);
  }, 30_000);
});

describe('commit messages', () => {
  const entry = { batchId: 'S1__a', rule: 'S1', file: 'src/a.js', retried: false };

  it('formats fix(<rule>): <n> issues in <file> [cobbler <id>]', () => {
    expect(commitMessage(entry, 1, false)).toBe('fix(S1): 1 issue in src/a.js [cobbler S1__a]');
    expect(commitMessage({ ...entry, retried: true }, 3, true)).toBe(
      'fix(S1): 3 issues in src/a.js [cobbler S1__a] (second pass) (attempt 2)',
    );
  });

  it("recognises only this pass's commit for this batch", () => {
    const first = commitMessage(entry, 1, false);
    const second = commitMessage({ ...entry, retried: true }, 1, false);
    expect(isFixCommit(first, 'S1__a', false)).toBe(true);
    expect(isFixCommit(first, 'S1__a', true)).toBe(false);
    expect(isFixCommit(second, 'S1__a', true)).toBe(true);
    expect(isFixCommit(second, 'S1__a', false)).toBe(false);
    expect(isFixCommit(first, 'S1__b', false)).toBe(false);
  });
});

describe('stepToResume', () => {
  const cp = (phase: 'after_superstep' | 'failed' | 'finished', completed: string[], next: string[], scheduled: string[] = []) => ({
    phase,
    completedNodeIds: completed,
    nextNodeIds: next,
    scheduledNodeIds: scheduled,
  });

  it('names the next step, the failed step, or nothing when finished', () => {
    expect(stepToResume(cp('after_superstep', ['input', 'triage'], ['fix']))).toBe('fix');
    expect(stepToResume(cp('failed', ['input', 'triage'], [], ['fix']))).toBe('fix');
    expect(stepToResume(cp('after_superstep', ['input'], ['triage']))).toBe('triage');
    expect(stepToResume(cp('finished', ['input', 'triage', 'fix', 'check', 'verify', 'record'], []))).toBeUndefined();
  });
});
