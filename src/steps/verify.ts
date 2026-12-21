import { timing } from '../config.ts';
import { Git } from '../git.ts';
import type { PrApi, PrRef } from '../gh.ts';
import type { Ledger, LedgerEntry } from '../ledger.ts';
import type { Logger } from '../log.ts';
import { npmCommand, run, sleep } from '../proc.ts';
import { branchName } from '../workflow.ts';

export interface VerifyRequest {
  entry: LedgerEntry;
  cwd: string;
  /** Inputs the differential check ran, for the PR body. */
  inputs: number;
  /** For recording the intermediate statuses (`pushed`, `pr_open`). */
  ledger: Ledger;
}

export type VerifyOutcome =
  | { status: 'kept'; prUrl?: string; prNumber?: number }
  | { status: 'gate_pending'; prUrl?: string; prNumber?: number }
  | { status: 'rejected'; reason: string; prUrl?: string; prNumber?: number };

/** npm test, push, PR, PR quality gate. */
export type Verifier = (req: VerifyRequest) => Promise<VerifyOutcome>;

/** Stub verifier: keeps every batch without pushing anything. */
export const stubVerifier: Verifier = async () => ({ status: 'kept' });

/** The quality gate lookup the Verifier needs; `SonarClient` is the real one. */
export interface GateApi {
  gateStatus(prNumber: number): Promise<string>;
}

export interface TestRun {
  ok: boolean;
  /** The last lines of output, for the log. */
  tail: string;
}

/** `npm test` in the target clone (a rollup build, then mocha). */
export async function runTargetTests(cwd: string, timeoutMs: number = timing.testTimeoutMs): Promise<TestRun> {
  const [cmd, args] = npmCommand(['test']);
  const result = await run(cmd, args, { cwd, timeoutMs });
  const tail = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/).slice(-20).join('\n');
  return { ok: result.code === 0 && !result.timedOut, tail };
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200);

function fixCount(entry: LedgerEntry): number {
  const fix = (entry.triage ?? []).filter((t) => t.verdict === 'fix').length;
  return fix > 0 ? fix : entry.issueKeys.length;
}

export function prTitle(entry: LedgerEntry): string {
  const n = fixCount(entry);
  return `fix(${entry.rule}): ${n} issue${n === 1 ? '' : 's'} in ${entry.file} [cobbler ${entry.batchId}]`;
}

/** The PR description: what was fixed, the Scout's triage, and the differential check result. */
export function prBody(entry: LedgerEntry, inputs: number): string {
  const tags = entry.triage ?? [];
  return [
    `Automated fix by Cobbler, batch \`${entry.batchId}\`.`,
    '',
    `- Rule: ${entry.rule}`,
    `- File: \`${entry.file}\``,
    `- Issues in the batch: ${entry.issueKeys.length}`,
    '',
    '## Triage',
    ...(tags.length > 0 ? tags.map((t) => `- \`${t.issueKey}\`: ${t.verdict}, ${oneLine(t.reason)}`) : ['- none recorded']),
    '',
    `Differential check: 0 differences across ${inputs} inputs.`,
  ].join('\n');
}

export interface PollOptions {
  /** How many times to ask; the wait between asks is `intervalMs`. */
  attempts: number;
  intervalMs: number;
  sleep: (ms: number) => Promise<void>;
  onPoll?: (status: string, attempt: number) => void;
}

/**
 * Asks for the PR's quality gate until it is `OK` or `ERROR`. `NONE` means the
 * analysis is still running, and an unreachable API counts the same, so a
 * hiccup never rejects a batch. Undefined when no answer came in time.
 */
export async function pollGate(gate: GateApi, prNumber: number, opts: PollOptions): Promise<'OK' | 'ERROR' | undefined> {
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    const status = await gate.gateStatus(prNumber).catch(() => 'NONE');
    opts.onPoll?.(status, attempt);
    if (status === 'OK' || status === 'ERROR') return status;
    if (attempt < opts.attempts) await opts.sleep(opts.intervalMs);
  }
  return undefined;
}

export interface VerifierOptions {
  logger: Logger;
  pr: PrApi;
  gate: GateApi;
  /** The PR's base branch. */
  baseBranch: string;
  runTests?: (cwd: string) => Promise<TestRun>;
  sleep?: (ms: number) => Promise<void>;
  gatePollMs?: number;
  gateTimeoutMs?: number;
}

/**
 * The real Verifier: `npm test`, `git push`, one PR, then the PR's quality
 * gate. Each side effect checks whether it already happened, so a run that
 * was killed anywhere continues without a second test run, push or PR:
 * the ledger's `pushed` and `pr_open` statuses mark how far it got, and a PR
 * that exists on GitHub but is missing from the ledger is found by its branch.
 */
export function createVerifier(options: VerifierOptions): Verifier {
  const runTests = options.runTests ?? runTargetTests;
  const wait = options.sleep ?? ((ms: number) => sleep(ms));
  const intervalMs = options.gatePollMs ?? timing.gatePollMs;
  const attempts = Math.floor((options.gateTimeoutMs ?? timing.gateTimeoutMs) / intervalMs) + 1;

  return async ({ entry, cwd, inputs, ledger }) => {
    const { batchId } = entry;
    const branch = branchName(batchId);
    const at = { batch: batchId, step: 'verify' };

    if (entry.status === 'checked') {
      const tests = await runTests(cwd);
      options.logger.info('verify.tests', { ...at, data: { ok: tests.ok, ...(tests.ok ? {} : { tail: tests.tail }) } });
      if (!tests.ok) return { status: 'rejected', reason: 'tests' };
      await new Git(cwd).push(branch, entry.retried);
      options.logger.info('verify.push', { ...at, data: { branch } });
      ledger.transition(batchId, 'pushed');
    }

    let pr: PrRef | undefined = entry.prNumber !== undefined && entry.prUrl ? { number: entry.prNumber, url: entry.prUrl } : undefined;
    pr ??= await options.pr.find(branch);
    if (!pr) {
      pr = await options.pr.create({ base: options.baseBranch, head: branch, title: prTitle(entry), body: prBody(entry, inputs) });
      options.logger.info('verify.pr', { ...at, data: { number: pr.number, url: pr.url } });
    }
    if (entry.status !== 'pr_open') ledger.transition(batchId, 'pr_open', { prUrl: pr.url, prNumber: pr.number });

    const prFields = { prUrl: pr.url, prNumber: pr.number };
    const verdict = await pollGate(options.gate, pr.number, {
      attempts,
      intervalMs,
      sleep: wait,
      onPoll: (status, attempt) => options.logger.info('gate.poll', { ...at, data: { status, attempt, pr: pr.number } }),
    });
    if (verdict === 'OK') return { status: 'kept', ...prFields };
    if (verdict === 'ERROR') return { status: 'rejected', reason: 'gate', ...prFields };
    return { status: 'gate_pending', ...prFields };
  };
}

/** Asks once more about a `gate_pending` batch; moves it to kept or rejected when the gate has answered. */
export async function recheckGate(entry: LedgerEntry, ledger: Ledger, gate: GateApi): Promise<LedgerEntry> {
  if (entry.status !== 'gate_pending' || entry.prNumber === undefined) return entry;
  const verdict = await pollGate(gate, entry.prNumber, { attempts: 1, intervalMs: 0, sleep: async () => {} });
  if (verdict === 'OK') return ledger.transition(entry.batchId, 'kept');
  if (verdict === 'ERROR') return ledger.transition(entry.batchId, 'rejected', { reason: 'gate' });
  return entry;
}
