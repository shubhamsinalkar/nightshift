/**
 * The overnight loop. Run as a child of supervisor.ts (M7), or directly:
 *
 *   npm run shift:run -- --stub --home <dir> --target <dir> [--hours 6] [--scout]
 *     [--batches <file>] [--exit-when-done] [--heartbeat-ms 60000] [--batch-spacing-ms 1200000] [--stub-delay-ms 0] [--stub-child]
 *
 * state/shift.json names the shift in progress. A process that finds it
 * unfinished logs `resume` instead of `shift.start` and finishes the batch it
 * names from that batch's checkpoint before taking the next planned one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGroqScout, logCalls, TRIAGE_INSTRUCTIONS, plainRuleText, triageBatch, type ScoutAsk } from './agents/scout.ts';
import { type Batch, type BatchesFile, loadOrBuildBatches, readBatchesFile } from './batches.ts';
import { CheckpointStore } from './checkpoints.ts';
import { makePaths, type Paths, paths as realPaths, readEnv, ROOT, runDateFolder, target, timing } from './config.ts';
import { writeJsonAtomic } from './fsutil.ts';
import { Git } from './git.ts';
import { canRetry, IN_PROGRESS, Ledger, TERMINAL } from './ledger.ts';
import { Logger } from './log.ts';
import { isNetworkError } from './network.ts';
import { reapOrphan } from './orphan.ts';
import { buildBatchesFile } from './plan.ts';
import { sleep } from './proc.ts';
import { SonarClient } from './sonar.ts';
import { createGroqReporter } from './agents/reporter.ts';
import { Gh } from './gh.ts';
import { writeMorningReport } from './morning.ts';
import { createDiffChecker, stubChecker } from './steps/check.ts';
import { createStubFixer, createTirionFixer, FixerUnavailableError } from './steps/fix.ts';
import { createVerifier, type GateApi, recheckGate, stubVerifier } from './steps/verify.ts';
import { type BatchDeps, isDone, resumableCheckpoint, runBatch, stepToResume } from './workflow.ts';

export interface ShiftState {
  runId: string;
  startedAt: string;
  endsAt: string;
  /** The batch whose workflow run started and has not been closed. */
  currentBatch?: string;
  lastBatchStartedAt?: string;
  endedAt?: string;
}

export function readShiftState(file: string): ShiftState | undefined {
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ShiftState;
}

/**
 * The shift to continue, or a new one. A saved shift is continued when it
 * has not ended and its end time is still ahead.
 */
export function openShift(saved: ShiftState | undefined, now: Date, hours: number): { state: ShiftState; resumed: boolean } {
  if (saved && !saved.endedAt && Date.parse(saved.endsAt) > now.getTime()) return { state: saved, resumed: true };
  const startedAt = now.toISOString();
  return {
    state: {
      runId: `shift-${startedAt.replace(/[:.]/g, '-')}`,
      startedAt,
      endsAt: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    },
    resumed: false,
  };
}

/** Milliseconds to wait before the next batch may start (batches start at least `spacingMs` apart). */
export function spacingWait(lastStartedAt: string | undefined, now: Date, spacingMs: number): number {
  if (!lastStartedAt) return 0;
  return Math.max(0, Date.parse(lastStartedAt) + spacingMs - now.getTime());
}

/** The batch to work on: the one in progress, else the first planned one in the shift's order. */
export function nextBatch(order: readonly Batch[], ledger: Ledger, current: string | undefined): Batch | undefined {
  const byId = new Map(order.map((b) => [b.batchId, b]));
  if (current && byId.has(current)) return byId.get(current);
  const started = ledger.all().find((e) => IN_PROGRESS.has(e.status) && byId.has(e.batchId));
  if (started) return byId.get(started.batchId);
  return order.find((b) => ledger.get(b.batchId)?.status === 'planned');
}

export interface ShiftOptions {
  paths: Paths;
  hours: number;
  exitWhenDone: boolean;
  heartbeatMs: number;
  batchSpacingMs: number;
  /** Builds the per-batch dependencies (stubs until M6). `endsAt` is the Fixer's deadline. */
  deps: (ctx: { ledger: Ledger; logger: Logger; git: Git; checkpoints: CheckpointStore; endsAt: number }) => BatchDeps;
  /** Builds batches.json when this shift has none yet. */
  buildBatches: (ctx: { logger: Logger }) => Promise<BatchesFile>;
  /**
   * The quality gate. With it, a shift that has no planned batch left re-checks
   * `gate_pending` batches, retries `rejected` ones once, then idles and
   * re-asks SonarQube every `recheckMs`. Without it (the stub), it only idles.
   */
  gate?: GateApi;
  recheckMs?: number;
  /** How long to wait before a batch that lost the connection is tried again. */
  networkRetryMs?: number;
  /** Called at the end time, before `shift.end` is logged: writes the morning report. */
  onEnd?: (ctx: { state: ShiftState; ledger: Ledger; logger: Logger; batches: BatchesFile }) => Promise<void>;
  now?: () => Date;
}

/**
 * The end-of-shift pass: asks again about `gate_pending` batches and sends
 * each rejected batch that may retry back to `planned`, once (see canRetry).
 * True when a batch is planned again.
 */
export async function settleBatches(ledger: Ledger, gate: GateApi, logger: Logger): Promise<boolean> {
  for (const entry of ledger.all().filter((e) => e.status === 'gate_pending')) {
    const after = await recheckGate(entry, ledger, gate);
    if (after.status !== entry.status) logger.info('gate.recheck', { batch: entry.batchId, data: { status: after.status, reason: after.reason } });
  }
  let planned = false;
  for (const entry of ledger.all().filter((e) => canRetry(e))) {
    ledger.retry(entry.batchId);
    logger.info('batch.retry', { batch: entry.batchId, data: { reason: entry.reason, previousModel: entry.model } });
    planned = true;
  }
  return planned;
}

export async function runShift(opts: ShiftOptions): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const p = opts.paths;
  const { state, resumed } = openShift(readShiftState(p.shift), now(), opts.hours);
  const save = (): void => writeJsonAtomic(p.shift, state);
  save();

  const logger = new Logger({ file: path.join(runDateFolder(new Date(state.startedAt), p.runs), 'log.jsonl'), runId: state.runId });
  const ledger = new Ledger(p.ledger);
  const checkpoints = new CheckpointStore(p.checkpoints);
  const git = new Git(p.target);
  const deps = opts.deps({ ledger, logger, git, checkpoints, endsAt: Date.parse(state.endsAt) });

  // Before anything touches the clone: stop a Fixer a killed shift left behind.
  const orphan = await reapOrphan(p.fixerPid);
  if (orphan !== undefined) logger.warn('fixer.orphan_killed', { data: { pid: orphan } });

  const { data: batches } = await loadOrBuildBatches(p.batches, () => opts.buildBatches({ logger }), {
    runId: state.runId,
  });
  ledger.plan(batches.batches);

  if (resumed) {
    // A batch that finished just before the kill, with nothing left to resume, is closed.
    const left = state.currentBatch;
    if (left && isDone(ledger.get(left)?.status ?? 'planned') && !resumableCheckpoint(deps, left)) {
      delete state.currentBatch;
      save();
    }
    const current = nextBatch(batches.batches, ledger, state.currentBatch);
    const saved = current ? resumableCheckpoint(deps, current.batchId) : undefined;
    const step = saved ? stepToResume(saved.checkpoint) : current ? 'triage' : undefined;
    const skipped = batches.batches
      .filter((b) => b.batchId !== current?.batchId && isDone(ledger.get(b.batchId)?.status ?? 'planned'))
      .map((b) => b.batchId);
    logger.info('resume', {
      ...(current ? { batch: current.batchId } : {}),
      ...(step ? { step } : {}),
      data: { pid: process.pid, fromCheckpoint: Boolean(saved), skipped },
    });
  } else {
    logger.info('shift.start', { data: { startedAt: state.startedAt, endsAt: state.endsAt, batches: batches.batches.length } });
  }

  const locks = git.removeStaleLocks();
  if (locks.length > 0) logger.warn('git.stale_lock', { data: { removed: locks } });

  const heartbeat = setInterval(() => {
    logger.info('heartbeat', state.currentBatch ? { batch: state.currentBatch } : {});
  }, opts.heartbeatMs);

  const endsAt = Date.parse(state.endsAt);
  const remaining = (): number => endsAt - now().getTime();
  const recheckMs = opts.recheckMs ?? timing.idleSonarRecheckMs;
  let lastSettle = Number.NEGATIVE_INFINITY;
  const networkRetryMs = opts.networkRetryMs ?? timing.fixerRetryDelayMs;
  let offline = false; // logs `network.wait` once per outage, not once per try
  try {
    while (remaining() > 0) {
      const batch = nextBatch(batches.batches, ledger, state.currentBatch);
      if (!batch) {
        if (opts.exitWhenDone) break;
        if (opts.gate && now().getTime() - lastSettle >= recheckMs) {
          lastSettle = now().getTime();
          try {
            if (await settleBatches(ledger, opts.gate, logger)) continue;
          } catch (err) {
            logger.warn('settle.error', { data: { message: (err instanceof Error ? err.message : String(err)).slice(0, 300) } });
          }
        }
        await sleep(Math.min(opts.heartbeatMs, remaining()));
        continue;
      }
      if (state.currentBatch !== batch.batchId) {
        const wait = spacingWait(state.lastBatchStartedAt, now(), opts.batchSpacingMs);
        if (wait > 0) {
          await sleep(Math.min(wait, remaining()));
          continue;
        }
        state.currentBatch = batch.batchId;
        state.lastBatchStartedAt = now().toISOString();
        save();
      }
      try {
        await runBatch(batch, deps);
        offline = false;
      } catch (err) {
        if (err instanceof FixerUnavailableError) {
          // Not the batch's fault: it keeps its status and checkpoint for the next shift.
          logger.warn('fixer.unavailable', { batch: batch.batchId, data: { message: err.message } });
          break;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (isNetworkError(message)) {
          // Keeps its status and checkpoint; the same batch is tried again.
          if (!offline) logger.warn('network.wait', { batch: batch.batchId, data: { message: message.slice(0, 300) } });
          offline = true;
          await sleep(Math.min(networkRetryMs, remaining()));
          continue;
        }
        offline = false;
        logger.error('batch.error', { batch: batch.batchId, data: { message: message.slice(0, 1000) } });
        const entry = ledger.get(batch.batchId);
        if (entry && !TERMINAL.has(entry.status)) {
          ledger.transition(batch.batchId, 'rejected', { reason: 'error' });
        }
        deps.checkpoints.remove(batch.batchId);
      }
      delete state.currentBatch;
      save();
    }
  } finally {
    clearInterval(heartbeat);
  }

  const counts: Record<string, number> = {};
  for (const e of ledger.all()) counts[e.status] = (counts[e.status] ?? 0) + 1;
  state.endedAt = now().toISOString();
  save();
  if (opts.onEnd) {
    try {
      await opts.onEnd({ state, ledger, logger, batches: batches });
    } catch (err) {
      logger.error('report.error', { data: { message: (err instanceof Error ? err.message : String(err)).slice(0, 500) } });
    }
  }
  logger.info('shift.end', { data: { endedAt: state.endedAt, counts } });
}

/** A rule's name and description as plain text, for agent prompts. */
export async function ruleSummary(sonar: SonarClient, ruleKey: string): Promise<string> {
  const rule = await sonar.rule(ruleKey);
  return plainRuleText(rule.html ? `${rule.name}. ${rule.html}` : rule.name);
}

/** Per-batch triage input: the rule text from SonarQube and the file from the base branch. */
export function makeTriage(
  sonar: SonarClient,
  git: Git,
  logger: Logger,
  baseBranch: string,
  ask: ScoutAsk | undefined,
): BatchDeps['triage'] {
  return (batch) =>
    triageBatch(
      async () => {
        const ruleText = await ruleSummary(sonar, batch.ruleKey);
        const source = await git.out(['show', `${baseBranch}:${batch.file}`]);
        return { batch, ruleText, source };
      },
      batch,
      ask && logCalls(ask, logger, { batch: batch.batchId, step: 'triage' }),
    );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      hours: { type: 'string', default: '6' },
      home: { type: 'string' },
      target: { type: 'string' },
      stub: { type: 'boolean', default: false },
      scout: { type: 'boolean', default: false },
      batches: { type: 'string' },
      'exit-when-done': { type: 'boolean', default: false },
      'heartbeat-ms': { type: 'string', default: String(timing.heartbeatMs) },
      'batch-spacing-ms': { type: 'string', default: String(timing.batchSpacingMs) },
      'stub-delay-ms': { type: 'string', default: '0' },
      'stub-child': { type: 'boolean', default: false },
    },
  });
  const real = !values.stub;
  if (!real && (!values.home || !values.target)) {
    throw new Error('--stub needs --home <dir> and --target <dir>: stub results must not reach the real ledger or clone.');
  }
  const p = real ? realPaths : makePaths(path.resolve(values.home!), path.resolve(values.target!));
  // The Scout is opt-in in a stub run, so the crash test stays offline even when keys are set.
  const envFile = path.join(ROOT, '.env');
  if ((real || values.scout) && fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = readEnv();
  const groqKey = real || values.scout ? env.GROQ_API_KEY : undefined;
  const sonar = new SonarClient({ token: env.SONAR_TOKEN });
  const num = (v: string | undefined, name: string): number => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a number >= 0`);
    return n;
  };

  await runShift({
    paths: p,
    hours: num(values.hours, 'hours'),
    exitWhenDone: values['exit-when-done'],
    heartbeatMs: Math.max(1, num(values['heartbeat-ms'], 'heartbeat-ms')),
    batchSpacingMs: num(values['batch-spacing-ms'], 'batch-spacing-ms'),
    buildBatches: async ({ logger }) => {
      if (values.batches) {
        const given = readBatchesFile(path.resolve(values.batches));
        if (!given) throw new Error(`No batches file at ${values.batches}`);
        return given;
      }
      const ask = groqKey ? logCalls(createGroqScout({ apiKey: groqKey }), logger) : undefined;
      return (await buildBatchesFile({ sonar, ask })).data;
    },
    ...(real
      ? {
          gate: sonar,
          onEnd: async (ctx: Parameters<NonNullable<ShiftOptions['onEnd']>>[0]) => {
            await writeMorningReport(ctx, p, groqKey ? logCalls(createGroqReporter({ apiKey: groqKey }), ctx.logger) : undefined);
          },
        }
      : {}),
    deps: ({ ledger, logger, git, checkpoints, endsAt }) => ({
      ledger,
      logger,
      git,
      checkpoints,
      baseBranch: target.defaultBranch,
      triage: makeTriage(
        sonar,
        git,
        logger,
        target.defaultBranch,
        groqKey ? createGroqScout({ apiKey: groqKey, instructions: TRIAGE_INSTRUCTIONS }) : undefined,
      ),
      fixer: real
        ? createTirionFixer({
            logger,
            describeRule: (ruleKey) => ruleSummary(sonar, ruleKey),
            pidFile: p.fixerPid,
            deadline: endsAt,
          })
        : createStubFixer({
            delayMs: num(values['stub-delay-ms'], 'stub-delay-ms'),
            ...(values['stub-child'] ? { childPidFile: p.fixerPid } : {}),
          }),
      checker: real ? createDiffChecker({ baseDir: p.base }) : stubChecker,
      verifier: real
        ? createVerifier({ logger, pr: new Gh(target.repo), gate: sonar, baseBranch: target.defaultBranch })
        : stubVerifier,
    }),
  });
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exitCode = 1;
  });
}
