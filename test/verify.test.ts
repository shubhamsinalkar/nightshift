import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Gh, GhError, type GhExec, type NewPr, type PrApi, type PrRef } from '../src/gh.ts';
import { Git } from '../src/git.ts';
import { Ledger, type LedgerEntry } from '../src/ledger.ts';
import { Logger, readLog } from '../src/log.ts';
import { npmCommand } from '../src/proc.ts';
import { type FetchFn, SonarClient } from '../src/sonar.ts';
import { createVerifier, type GateApi, pollGate, prBody, prTitle, recheckGate } from '../src/steps/verify.ts';
import { verifyStep } from '../src/workflow.ts';
import { fixtureBatch, makeTargetRepo } from './fixtures/target.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const BATCH = 'S7773__alpha';
const PR: PrRef = { number: 7, url: 'https://github.com/shubhamsinalkar/expr-eval/pull/7' };

const entryWith = (patch: Partial<LedgerEntry> = {}): LedgerEntry => ({
  batchId: BATCH,
  rule: 'S7773',
  file: 'src/alpha.js',
  issueKeys: ['k1', 'k2'],
  status: 'checked',
  attempts: 1,
  retried: false,
  history: [],
  updatedAt: '2026-12-21T00:00:00.000Z',
  triage: [
    { issueKey: 'k1', verdict: 'fix', reason: 'isNaN\n  is unsafe' },
    { issueKey: 'k2', verdict: 'likely_false_positive', reason: 'checked first' },
  ],
  ...patch,
});

describe('npmCommand', () => {
  it('goes through cmd.exe on Windows, where npm is a .cmd file', () => {
    expect(npmCommand(['test'], 'win32')).toEqual(['cmd.exe', ['/d', '/s', '/c', 'npm', 'test']]);
    expect(npmCommand(['test'], 'linux')).toEqual(['npm', ['test']]);
  });
});

describe('Gh', () => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });

  it('lists pull requests of the branch on the target repo, never on the default one', async () => {
    const exec = vi.fn<GhExec>(async () => ok('[{"number":3,"url":"https://x/pull/3"}]'));
    const found = await new Gh('me/repo', exec).find('fix/a');
    expect(found).toEqual({ number: 3, url: 'https://x/pull/3' });
    expect(exec.mock.calls[0]?.[0]).toEqual(['pr', 'list', '--repo', 'me/repo', '--head', 'fix/a', '--json', 'number,url']);
  });

  it('finds nothing when the list is empty', async () => {
    expect(await new Gh('me/repo', async () => ok('[]')).find('fix/a')).toBeUndefined();
  });

  it('creates a pull request with the body on stdin and reads its number from the URL', async () => {
    const exec = vi.fn<GhExec>(async () => ok('Creating pull request\nhttps://github.com/me/repo/pull/12\n'));
    const made = await new Gh('me/repo', exec).create({ base: 'master', head: 'fix/a', title: 'T', body: 'line 1\nline 2' });
    expect(made).toEqual({ number: 12, url: 'https://github.com/me/repo/pull/12' });
    const [args, input] = exec.mock.calls[0] ?? [];
    expect(args).toEqual(['pr', 'create', '--repo', 'me/repo', '--base', 'master', '--head', 'fix/a', '--title', 'T', '--body-file', '-']);
    expect(input).toBe('line 1\nline 2');
  });

  it('fails on a non-zero exit, and on output without a pull request URL', async () => {
    const pr: NewPr = { base: 'master', head: 'h', title: 't', body: 'b' };
    await expect(new Gh('r', async () => ({ code: 1, stdout: '', stderr: 'boom' })).create(pr)).rejects.toThrow(GhError);
    await expect(new Gh('r', async () => ok('done')).create(pr)).rejects.toThrow(/no pull request URL/);
  });
});

describe('SonarClient.gateStatus', () => {
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('asks for the quality gate of the pull request and returns its status', async () => {
    const fetchFn = vi.fn<FetchFn>(async () => json({ projectStatus: { status: 'OK' } }));
    const status = await new SonarClient({ fetchFn, baseUrl: 'https://sonar.example' }).gateStatus(7);
    expect(status).toBe('OK');
    const url = new URL(fetchFn.mock.calls[0]?.[0] ?? '');
    expect(url.pathname).toBe('/api/qualitygates/project_status');
    expect(url.searchParams.get('projectKey')).toBe('shubhamsinalkar_expr-eval');
    expect(url.searchParams.get('pullRequest')).toBe('7');
  });

  it('says NONE when the answer has no status, and throws on an HTTP error', async () => {
    expect(await new SonarClient({ fetchFn: async () => json({}) }).gateStatus(1)).toBe('NONE');
    await expect(new SonarClient({ fetchFn: async () => json({}, 500) }).gateStatus(1)).rejects.toThrow(/500/);
  });
});

describe('prTitle and prBody', () => {
  it('names the rule, the fix count, the file and the batch', () => {
    expect(prTitle(entryWith())).toBe('fix(S7773): 1 issue in src/alpha.js [cobbler S7773__alpha]');
    expect(prTitle(entryWith({ triage: [] }))).toBe('fix(S7773): 2 issues in src/alpha.js [cobbler S7773__alpha]');
  });

  it('lists the triage and says 0 differences across N inputs', () => {
    const body = prBody(entryWith(), 2000);
    expect(body).toContain('- `k1`: fix, isNaN is unsafe');
    expect(body).toContain('- `k2`: likely_false_positive, checked first');
    expect(body).toContain('Differential check: 0 differences across 2000 inputs.');
  });
});

describe('pollGate', () => {
  const sequence = (...statuses: (string | Error)[]): GateApi => {
    let i = 0;
    return {
      gateStatus: vi.fn(async () => {
        const next = statuses[Math.min(i++, statuses.length - 1)] as string | Error;
        if (next instanceof Error) throw next;
        return next;
      }),
    };
  };
  const options = (attempts: number) => ({ attempts, intervalMs: 60_000, sleep: vi.fn(async () => {}) });

  it('waits while the status is NONE, then returns OK', async () => {
    const opts = options(5);
    expect(await pollGate(sequence('NONE', 'NONE', 'OK'), 1, opts)).toBe('OK');
    expect(opts.sleep).toHaveBeenCalledTimes(2);
    expect(opts.sleep).toHaveBeenCalledWith(60_000);
  });

  it('returns ERROR when the gate fails', async () => {
    expect(await pollGate(sequence('ERROR'), 1, options(3))).toBe('ERROR');
  });

  it('gives up with no answer after the last attempt, without a trailing wait', async () => {
    const opts = options(3);
    const gate = sequence('NONE');
    expect(await pollGate(gate, 1, opts)).toBeUndefined();
    expect(gate.gateStatus).toHaveBeenCalledTimes(3);
    expect(opts.sleep).toHaveBeenCalledTimes(2);
  });

  it('treats an unreachable API as no answer yet', async () => {
    expect(await pollGate(sequence(new Error('offline'), 'OK'), 1, options(3))).toBe('OK');
    expect(await pollGate(sequence(new Error('offline')), 1, options(2))).toBeUndefined();
  });
});

describe('createVerifier', () => {
  let dir: string;
  let remote: string;
  let git: Git;
  let ledger: Ledger;
  let logger: Logger;

  beforeEach(async () => {
    dir = makeTempDir();
    const repo = path.join(dir, 'clone');
    remote = path.join(dir, 'remote.git');
    fs.mkdirSync(remote);
    await new Git(remote).raw(['init', '--bare']);
    git = await makeTargetRepo(repo);
    await git.raw(['remote', 'add', 'origin', remote]);
    await git.raw(['checkout', '-b', `fix/${BATCH}`]);
    fs.writeFileSync(path.join(repo, 'src', 'alpha.js'), 'export function alpha(x) {\n  return Number.isNaN(x);\n}\n');
    await git.raw(['commit', '-am', `fix(S7773): 1 issue in src/alpha.js [cobbler ${BATCH}]`]);

    ledger = new Ledger(path.join(dir, 'ledger.json'));
    ledger.plan([{ batchId: BATCH, rule: 'S7773', file: 'src/alpha.js', issues: [{ key: 'k1' }, { key: 'k2' }] }]);
    ledger.transition(BATCH, 'branched', { attempts: 1 });
    ledger.transition(BATCH, 'fixed');
    ledger.transition(BATCH, 'checked', { inputs: 2000, triage: entryWith().triage as NonNullable<LedgerEntry['triage']> });
    logger = new Logger({ file: path.join(dir, 'log.jsonl'), runId: 'test' });
  });
  afterEach(() => removeDir(dir));

  const remoteHasBranch = async (): Promise<boolean> =>
    (await new Git(remote).raw(['rev-parse', '--verify', '--quiet', `refs/heads/fix/${BATCH}`], [0, 1])).code === 0;

  function setup(opts: { tests?: boolean; gate?: string[]; open?: PrRef } = {}) {
    const runTests = vi.fn(async () => ({ ok: opts.tests ?? true, tail: 'mocha output' }));
    let open = opts.open;
    const create = vi.fn(async (_pr: NewPr) => (open = PR));
    const find = vi.fn(async () => open);
    const pr: PrApi = { find, create };
    const answers = opts.gate ?? ['OK'];
    let polls = 0;
    const gateStatus = vi.fn(async () => answers[Math.min(polls++, answers.length - 1)] as string);
    const verifier = createVerifier({
      logger,
      pr,
      gate: { gateStatus },
      baseBranch: 'master',
      runTests,
      sleep: async () => {},
      gatePollMs: 1000,
      gateTimeoutMs: 3000,
    });
    const verify = () => verifyStep(fixtureBatch('alpha', 2), { ledger, git, verifier });
    return { runTests, create, find, gateStatus, verify };
  }

  it('runs the tests, pushes, opens one PR and keeps the batch when the gate is OK', async () => {
    const s = setup();
    const result = await s.verify();
    expect(result.status).toBe('kept');
    expect(s.runTests).toHaveBeenCalledTimes(1);
    expect(await remoteHasBranch()).toBe(true);
    expect(s.create).toHaveBeenCalledTimes(1);
    const created = s.create.mock.calls[0]?.[0] as NewPr;
    expect(created).toMatchObject({ base: 'master', head: `fix/${BATCH}` });
    expect(created.title).toContain(`[cobbler ${BATCH}]`);
    expect(created.body).toContain('0 differences across 2000 inputs');

    const entry = ledger.get(BATCH) as LedgerEntry;
    expect(entry).toMatchObject({ status: 'kept', prNumber: 7, prUrl: PR.url });
    expect(entry.history.map((h) => h.status)).toEqual(['planned', 'branched', 'fixed', 'checked', 'pushed', 'pr_open', 'kept']);
    const events = readLog(logger.file).map((l) => l.event);
    expect(events).toEqual(expect.arrayContaining(['verify.tests', 'verify.push', 'verify.pr', 'gate.poll']));
  }, 30_000);

  it('running it again opens no second PR and runs nothing', async () => {
    const s = setup();
    await s.verify();
    const again = await s.verify();
    expect(again).toMatchObject({ status: 'kept', note: 'done' });
    expect(s.create).toHaveBeenCalledTimes(1);
    expect(s.runTests).toHaveBeenCalledTimes(1);
    expect(s.gateStatus).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('rejects with reason tests, and pushes nothing, when the tests are red', async () => {
    const s = setup({ tests: false });
    const result = await s.verify();
    expect(result.status).toBe('rejected');
    expect(ledger.get(BATCH)).toMatchObject({ status: 'rejected', reason: 'tests' });
    expect(await remoteHasBranch()).toBe(false);
    expect(s.create).not.toHaveBeenCalled();
    expect(s.gateStatus).not.toHaveBeenCalled();
    const line = readLog(logger.file).find((l) => l.event === 'verify.tests');
    expect(line?.data).toMatchObject({ ok: false, tail: 'mocha output' });
  }, 30_000);

  it('rejects with reason gate when the quality gate fails, and records the PR', async () => {
    const s = setup({ gate: ['NONE', 'ERROR'] });
    expect((await s.verify()).status).toBe('rejected');
    expect(ledger.get(BATCH)).toMatchObject({ status: 'rejected', reason: 'gate', prNumber: 7 });
    expect(s.gateStatus).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('goes to gate_pending when no answer comes in time, and recheckGate settles it later', async () => {
    const s = setup({ gate: ['NONE'] });
    expect((await s.verify()).status).toBe('gate_pending');
    expect(s.gateStatus).toHaveBeenCalledTimes(4); // 3000 ms / 1000 ms + 1
    const pending = ledger.get(BATCH) as LedgerEntry;
    expect(pending).toMatchObject({ status: 'gate_pending', prNumber: 7 });

    expect((await recheckGate(pending, ledger, { gateStatus: async () => 'NONE' })).status).toBe('gate_pending');
    expect((await recheckGate(pending, ledger, { gateStatus: async () => 'OK' })).status).toBe('kept');
    expect(s.create).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('recheckGate rejects a pending batch whose gate failed, and ignores other statuses', async () => {
    const s = setup({ gate: ['NONE'] });
    await s.verify();
    const pending = ledger.get(BATCH) as LedgerEntry;
    expect(await recheckGate(pending, ledger, { gateStatus: async () => 'ERROR' })).toMatchObject({ status: 'rejected', reason: 'gate' });
    const gate = { gateStatus: vi.fn(async () => 'OK') };
    expect(await recheckGate(entryWith(), ledger, gate)).toMatchObject({ status: 'checked' });
    expect(gate.gateStatus).not.toHaveBeenCalled();
  }, 30_000);

  it('after a crash following the push, finds the existing PR instead of opening a second', async () => {
    ledger.transition(BATCH, 'pushed');
    const s = setup({ open: PR });
    expect((await s.verify()).status).toBe('kept');
    expect(s.create).not.toHaveBeenCalled();
    expect(s.runTests).not.toHaveBeenCalled();
    expect(ledger.get(BATCH)).toMatchObject({ status: 'kept', prNumber: 7 });
  }, 30_000);

  it('after a crash following the PR, runs no tests, no push and no PR call', async () => {
    ledger.transition(BATCH, 'pushed');
    ledger.transition(BATCH, 'pr_open', { prUrl: PR.url, prNumber: PR.number });
    const s = setup();
    expect((await s.verify()).status).toBe('kept');
    expect(s.runTests).not.toHaveBeenCalled();
    expect(s.find).not.toHaveBeenCalled();
    expect(s.create).not.toHaveBeenCalled();
    expect(await remoteHasBranch()).toBe(false); // the push was not repeated
  }, 30_000);

  it('refuses a batch that was not checked', async () => {
    const other = new Ledger(path.join(dir, 'other.json'));
    other.plan([{ batchId: BATCH, rule: 'S7773', file: 'src/alpha.js', issues: [{ key: 'k1' }] }]);
    const s = setup();
    const verifier = createVerifier({ logger, pr: { find: s.find, create: s.create }, gate: { gateStatus: s.gateStatus }, baseBranch: 'master' });
    await expect(verifyStep(fixtureBatch('alpha', 1), { ledger: other, git, verifier })).rejects.toThrow(/needs a checked batch/);
  });
});
