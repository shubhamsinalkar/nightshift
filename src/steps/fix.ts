import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import type { BatchIssue } from '../batches.ts';
import { batching, models, timing } from '../config.ts';
import { Git } from '../git.ts';
import type { Counterexample } from '../ledger.ts';
import type { Logger } from '../log.ts';
import { runTracked } from '../orphan.ts';
import { killTree, sleep } from '../proc.ts';
import { type CallTirion, classifyRun, createTirionCall, type Outcome } from '../tirion.ts';

export interface FixRequest {
  batchId: string;
  rule: string;
  ruleKey: string;
  file: string;
  /** The issues the Scout tagged `fix`. */
  issues: BatchIssue[];
  /** Working copy of the target, already on `fix/<batchId>`. */
  cwd: string;
  /** Set on the second try after a differential check found a difference. */
  counterexample?: Counterexample;
  /** The model that fixed this batch before (the end-of-shift retry): the other one is tried first. */
  avoidModel?: string;
}

export interface FixResult {
  /** The model that made the edit, for the ledger and the report. */
  model: string;
}

/**
 * Edits the working copy to fix the batch's issues. It must not commit:
 * Cobbler commits the diff itself.
 */
export type Fixer = (req: FixRequest) => Promise<FixResult>;

/** Tirion failed for a reason that waiting or switching models does not cure. */
export class FixerError extends Error {
  override name = 'FixerError';
}

/**
 * No Fixer became available before the deadline. The batch is not at fault:
 * callers leave it in progress instead of rejecting it.
 */
export class FixerUnavailableError extends Error {
  override name = 'FixerUnavailableError';

  constructor(readonly until: number) {
    super(`No Fixer available before the deadline; next try possible at ${new Date(until).toISOString()}`);
  }
}

export function buildFixPrompt(req: FixRequest, ruleText: string): string {
  const lines = [
    'Fix SonarQube issues in this repository.',
    '',
    `Rule ${req.ruleKey}: ${ruleText}`,
    `File: ${req.file}`,
    '',
    `Issues to fix (${req.issues.length}):`,
    ...req.issues.map((i) => `- ${req.file} line ${i.line ?? '-'}: ${i.message}`),
    '',
    'Requirements:',
    '- Fix only these issues and change nothing else.',
    '- Keep behavior identical for every input: the same result, or the same error class and message.',
    `- Edit files under ${batching.sourceDir} only and leave tests untouched.`,
    '- Make no commits. Use your file editing tools and run no commands.',
  ];
  const c = req.counterexample;
  if (c) {
    lines.push(
      '',
      'A previous fix of these issues changed behavior. This input must give the same result as the original code:',
      `- expression: ${inspect(c.expr)}`,
      `- variables: ${inspect(c.vars, { depth: 5, breakLength: Infinity })}`,
      `- original result: ${inspect(c.before, { depth: 5, breakLength: Infinity })}`,
      `- result after the previous fix: ${inspect(c.after, { depth: 5, breakLength: Infinity })}`,
    );
  }
  return lines.join('\n');
}

export interface FixerModel {
  profile: string;
  model: string;
}

export interface TirionFixerOptions {
  logger: Pick<Logger, 'log'>;
  /** Plain-text description of a rule, for the prompt. */
  describeRule: (ruleKey: string) => Promise<string>;
  /** Where the running Tirion's pid is saved (see orphan.ts). */
  pidFile: string;
  call?: CallTirion;
  /** Epoch ms the Fixer never waits past; unset means it waits as long as it takes. */
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Whether tracked files under src/ differ from HEAD. */
async function hasSourceEdits(git: Git): Promise<boolean> {
  const dir = batching.sourceDir.replace(/\/$/, '');
  return (await git.raw(['diff', '--quiet', 'HEAD', '--', dir], [0, 1])).code === 1;
}

/** What one fix request needs across its Tirion calls. */
interface Job {
  git: Git;
  /** Branch and commit of the working copy before the first call. */
  branch: string;
  head: string;
  cwd: string;
  prompt: string;
  log: { batch: string; step: string };
  /** The profiles in the order they are tried. */
  choices: readonly FixerModel[];
}

const CHOICES: readonly FixerModel[] = [models.fixer, models.fixerBackup];

/** CHOICES, with the model to avoid last (a stable sort keeps the rest in order). */
export function orderChoices(avoidModel: string | undefined): FixerModel[] {
  return [...CHOICES].sort((a, b) => Number(a.model === avoidModel) - Number(b.model === avoidModel));
}

const EVENT_OF = { limit: 'fixer.limit', connection: 'fixer.connection_lost', failed: 'fixer.error' } as const;

class TirionFixer {
  private readonly call: CallTirion;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;
  /** Profile -> epoch ms until which it is not tried. */
  private readonly blockedUntil = new Map<string, number>();

  constructor(private readonly opts: TirionFixerOptions) {
    this.call = opts.call ?? createTirionCall({ pidFile: opts.pidFile });
    this.now = opts.now ?? Date.now;
    this.wait = opts.sleep ?? sleep;
  }

  async fix(req: FixRequest): Promise<FixResult> {
    const job = await this.prepare(req);
    for (;;) {
      const model = await this.tryProfiles(job);
      if (model) return { model };
      await this.sleepUntilReset(job);
    }
  }

  private async prepare(req: FixRequest): Promise<Job> {
    const git = new Git(req.cwd);
    const ruleText = await this.opts.describeRule(req.ruleKey).catch(() => req.ruleKey);
    return {
      git,
      branch: await git.currentBranch(),
      head: await git.out(['rev-parse', 'HEAD']),
      cwd: req.cwd,
      prompt: buildFixPrompt(req, ruleText),
      log: { batch: req.batchId, step: req.counterexample ? 'check' : 'fix' },
      choices: orderChoices(req.avoidModel),
    };
  }

  /** The model that fixed the batch; undefined when no profile is available. */
  private async tryProfiles(job: Job): Promise<string | undefined> {
    for (const choice of job.choices) {
      if ((this.blockedUntil.get(choice.profile) ?? 0) > this.now()) continue;
      const isBackup = choice.profile !== models.fixer.profile;
      if (isBackup) this.opts.logger.log('warn', 'fixer.fallback', { ...job.log, data: { ...choice } });
      const outcome = await this.attempt(job, choice);
      if (outcome.kind === 'done') return choice.model;
      // A broken primary is a real error. A broken backup (no key, say) must
      // not reject a batch that is only waiting for the primary's limit.
      if (outcome.kind === 'failed' && !isBackup) throw new FixerError(outcome.detail);
      this.block(job, choice, outcome);
    }
    return undefined;
  }

  /** One profile's answer, with the same call repeated after a lost connection. */
  private async attempt(job: Job, choice: FixerModel): Promise<Outcome> {
    for (let retry = 0; ; retry++) {
      const outcome = await this.callOnce(job, choice);
      if (outcome.kind !== 'connection' || retry >= timing.fixerRetries) return outcome;
      await this.wait(timing.fixerRetryDelayMs);
    }
  }

  private async callOnce(job: Job, choice: FixerModel): Promise<Outcome> {
    const { git, branch, head } = job;
    await git.discardChanges(); // partial edits of an earlier try
    const run = await this.call({ prompt: job.prompt, cwd: job.cwd, ...choice });
    if ((await git.currentBranch()) !== branch) throw new FixerError(`Tirion switched away from ${branch}`);
    // Cobbler commits the diff itself; undo any commit but keep its edits.
    if ((await git.out(['rev-parse', 'HEAD'])) !== head) await git.raw(['reset', head]);
    this.opts.logger.log('info', 'fixer.call', {
      ...job.log,
      data: { ...choice, exitCode: run.exitCode, classification: run.classification, usage: run.usage },
    });
    return classifyRun(run, await hasSourceEdits(git));
  }

  private block(job: Job, choice: FixerModel, outcome: Exclude<Outcome, { kind: 'done' }>): void {
    const resetsInMs = outcome.kind === 'limit' ? outcome.resetsInMs : undefined;
    const fallbackMs = outcome.kind === 'connection' ? timing.connectionSleepMs : timing.limitDefaultSleepMs;
    const until = this.now() + (resetsInMs ?? fallbackMs);
    this.blockedUntil.set(choice.profile, until);
    this.opts.logger.log('warn', EVENT_OF[outcome.kind], {
      ...job.log,
      data: { ...choice, detail: outcome.detail, until: new Date(until).toISOString() },
    });
  }

  private async sleepUntilReset(job: Job): Promise<void> {
    const { deadline } = this.opts;
    const until = Math.min(...CHOICES.map((c) => this.blockedUntil.get(c.profile) ?? 0));
    this.opts.logger.log('warn', 'fixer.sleep', { ...job.log, data: { until: new Date(until).toISOString() } });
    await this.wait(Math.max(0, Math.min(until, deadline ?? until) - this.now()));
    if (deadline !== undefined && this.now() >= deadline) throw new FixerUnavailableError(until);
  }
}

/**
 * The Fixer on Tirion. A limit switches to the backup profile; when both are
 * unavailable it sleeps until one resets and tries again, so a limit or a
 * lost connection never surfaces as a failure of the batch. Which profile is
 * limited is remembered across batches.
 */
export function createTirionFixer(opts: TirionFixerOptions): Fixer {
  const fixer = new TirionFixer(opts);
  return (req) => fixer.fix(req);
}

export const STUB_MODEL = 'stub';

/**
 * Stub fixer for tests and the crash test: appends one comment line to the
 * batch's file after an optional delay (so a kill can land mid-fix). With
 * `childPidFile` it also runs a long-lived child process during the delay, as
 * the real Fixer runs Tirion; the child is detached so it outlives a killed
 * shift.
 */
export function createStubFixer(opts: { delayMs?: number; childPidFile?: string } = {}): Fixer {
  return async (req) => {
    let childPid: number | undefined;
    const child = opts.childPidFile
      ? runTracked(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
          pidFile: opts.childPidFile,
          detached: true,
          onSpawn: (pid) => {
            childPid = pid;
          },
        })
      : undefined;
    if (opts.delayMs) await sleep(opts.delayMs);
    if (childPid !== undefined) killTree(childPid);
    await child;
    const file = path.join(req.cwd, req.file);
    const note = req.counterexample ? ' (retry)' : '';
    fs.appendFileSync(file, `// cobbler stub fix for ${req.batchId}${note}\n`);
    return { model: STUB_MODEL };
  };
}
