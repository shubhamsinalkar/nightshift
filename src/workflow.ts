import {
  AgentWorkflowRunner,
  type AgentWorkflowCheckpoint,
  defineWorkflow,
  OmegaRuntime,
  tool,
  ToolRegistry,
  toolStep,
} from '@future-agi/omega-core';
import type { TriageResult } from './agents/scout.ts';
import type { Batch } from './batches.ts';
import { batching } from './config.ts';
import type { CheckpointStore, SavedCheckpoint } from './checkpoints.ts';
import type { Git } from './git.ts';
import { type BatchStatus, type Counterexample, type Ledger, type LedgerEntry, TERMINAL } from './ledger.ts';
import type { Logger } from './log.ts';
import type { DiffChecker } from './steps/check.ts';
import { type Fixer, FixerUnavailableError } from './steps/fix.ts';
import type { Verifier } from './steps/verify.ts';

export const STEPS = ['triage', 'fix', 'check', 'verify', 'record'] as const;
export type StepName = (typeof STEPS)[number];

export const WORKFLOW_ID = 'cobbler-batch';

export interface BatchDeps {
  ledger: Ledger;
  logger: Logger;
  /** Git in the target working copy. */
  git: Git;
  baseBranch: string;
  triage: (batch: Batch) => Promise<TriageResult>;
  fixer: Fixer;
  checker: DiffChecker;
  verifier: Verifier;
  checkpoints: CheckpointStore;
}

export const branchName = (batchId: string): string => `fix/${batchId}`;
export const commitMarker = (batchId: string): string => `[cobbler ${batchId}]`;

const SECOND_FIX_SUFFIX = '(attempt 2)';
const SECOND_PASS_SUFFIX = '(second pass)';

/**
 * `fix(<rule>): <n> issues in <file> [cobbler <batchId>]`, plus `(second pass)`
 * in the end-of-shift retry and `(attempt 2)` on the fix that follows a
 * counterexample. The suffixes tell the commits of different tries apart.
 */
export function commitMessage(
  entry: Pick<LedgerEntry, 'batchId' | 'rule' | 'file' | 'retried'>,
  issues: number,
  secondFix: boolean,
): string {
  let msg = `fix(${entry.rule}): ${issues} issue${issues === 1 ? '' : 's'} in ${entry.file} ${commitMarker(entry.batchId)}`;
  if (entry.retried) msg += ` ${SECOND_PASS_SUFFIX}`;
  if (secondFix) msg += ` ${SECOND_FIX_SUFFIX}`;
  return msg;
}

/** Whether a commit subject is this batch's fix commit for this pass. */
export function isFixCommit(subject: string, batchId: string, retried: boolean): boolean {
  return subject.includes(commitMarker(batchId)) && subject.includes(SECOND_PASS_SUFFIX) === retried;
}

/** A status after which the workflow has nothing left to do. */
export function isDone(status: BatchStatus): boolean {
  return TERMINAL.has(status) || status === 'gate_pending';
}

const RANK: Partial<Record<BatchStatus, number>> = { planned: 0, branched: 1, fixed: 2, checked: 3, pushed: 4, pr_open: 5 };
const reached = (status: BatchStatus, goal: BatchStatus): boolean => (RANK[status] ?? 99) >= (RANK[goal] ?? 99);

function mustGet(ledger: Ledger, batchId: string): LedgerEntry {
  const entry = ledger.get(batchId);
  if (!entry) throw new Error(`Batch ${batchId} is not in the ledger`);
  return entry;
}

function fixIssues(batch: Batch, entry: LedgerEntry) {
  const fix = new Set((entry.triage ?? []).filter((t) => t.verdict === 'fix').map((t) => t.issueKey));
  return batch.issues.filter((i) => fix.has(i.key));
}

export interface StepOutput {
  batchId: string;
  status: BatchStatus;
  note?: string;
}

const out = (entry: LedgerEntry, note?: string): StepOutput =>
  note ? { batchId: entry.batchId, status: entry.status, note } : { batchId: entry.batchId, status: entry.status };

/** 1. triage: tag the issues once; no `fix` tag -> skipped. */
export async function triageStep(batch: Batch, deps: BatchDeps): Promise<StepOutput> {
  let entry = mustGet(deps.ledger, batch.batchId);
  if (isDone(entry.status)) return out(entry, 'done');
  if (!entry.triage) {
    const result = await deps.triage(batch);
    deps.logger.info('triage', {
      batch: batch.batchId,
      step: 'triage',
      data: { source: result.source, calls: result.calls, fallbackReason: result.fallbackReason },
    });
    entry = deps.ledger.update(batch.batchId, { triage: result.tags });
  }
  if (entry.status === 'planned' && fixIssues(batch, entry).length === 0) {
    entry = deps.ledger.transition(batch.batchId, 'skipped', { reason: 'no-fix' });
  }
  return out(entry);
}

/**
 * Stages tracked changes under src/ and commits them; false when there was
 * nothing to commit. Whatever else the Fixer touched is dropped, so the tests
 * and the check see exactly the committed code.
 */
async function commitFix(deps: BatchDeps, entry: LedgerEntry, issues: number, retry: boolean): Promise<boolean> {
  await deps.git.stageTracked(batching.sourceDir.replace(/\/$/, ''));
  const staged = await deps.git.hasStagedChanges();
  if (staged) await deps.git.commit(commitMessage(entry, issues, retry));
  await deps.git.discardChanges();
  return staged;
}

/**
 * 2. fix: one commit on fix/<batchId>. If the branch already has this
 * pass's fix commit (a crash after the commit), the Fixer is not called.
 */
export async function fixStep(batch: Batch, deps: BatchDeps): Promise<StepOutput> {
  let entry = mustGet(deps.ledger, batch.batchId);
  if (isDone(entry.status)) return out(entry, 'done');
  if (reached(entry.status, 'fixed')) return out(entry, 'already fixed');
  const branch = branchName(batch.batchId);
  const issues = fixIssues(batch, entry);

  if (await deps.git.branchExists(branch)) {
    const subjects = await deps.git.commitsSince(deps.baseBranch, branch);
    if (subjects.some((s) => isFixCommit(s, batch.batchId, entry.retried))) {
      await deps.git.checkout(branch);
      await deps.git.discardChanges();
      entry = deps.ledger.transition(batch.batchId, 'fixed');
      return out(entry, 'commit exists, Fixer skipped');
    }
  }

  await deps.git.freshBranch(branch, deps.baseBranch);
  // Set, not incremented, so a re-run after a crash counts the same call once.
  entry = deps.ledger.transition(batch.batchId, 'branched', { attempts: 1 });
  const result = await deps.fixer({
    batchId: batch.batchId,
    rule: batch.rule,
    ruleKey: batch.ruleKey,
    file: batch.file,
    issues,
    cwd: deps.git.cwd,
    ...(entry.retried && entry.model ? { avoidModel: entry.model } : {}),
  });
  if (!(await commitFix(deps, entry, issues.length, false))) {
    entry = deps.ledger.transition(batch.batchId, 'rejected', { reason: 'no-change', model: result.model });
    return out(entry);
  }
  entry = deps.ledger.transition(batch.batchId, 'fixed', { model: result.model });
  return out(entry);
}

/** The second fix, with the counterexample in the request. False when it changed nothing. */
async function refix(batch: Batch, deps: BatchDeps, entry: LedgerEntry, counterexample: Counterexample): Promise<boolean> {
  const issues = fixIssues(batch, entry);
  await deps.git.freshBranch(branchName(batch.batchId), deps.baseBranch);
  const second = deps.ledger.update(batch.batchId, { attempts: 2 });
  const result = await deps.fixer({
    batchId: batch.batchId,
    rule: batch.rule,
    ruleKey: batch.ruleKey,
    file: batch.file,
    issues,
    cwd: deps.git.cwd,
    counterexample,
  });
  deps.ledger.update(batch.batchId, { model: result.model });
  return commitFix(deps, second, issues.length, true);
}

/**
 * 3. check: 0 differences -> checked. The first counterexample is stored and
 * the batch is fixed once more with it; a second one -> rejected
 * (behavior-change). A stored counterexample without an `(attempt 2)` commit
 * on the branch means a crash during that second fix, so it is redone.
 */
export async function checkStep(batch: Batch, deps: BatchDeps): Promise<StepOutput> {
  let entry = mustGet(deps.ledger, batch.batchId);
  if (isDone(entry.status)) return out(entry, 'done');
  if (reached(entry.status, 'checked')) return out(entry, 'already checked');
  const branch = branchName(batch.batchId);
  await deps.git.checkout(branch);

  const head = (await deps.git.commitsSince(deps.baseBranch, branch))[0] ?? '';
  const refixed = head.includes(SECOND_FIX_SUFFIX);
  let pending = entry.counterexample && !refixed ? entry.counterexample : undefined;

  if (!pending) {
    const result = await deps.checker({ batchId: batch.batchId, cwd: deps.git.cwd });
    if (result.differences === 0) {
      entry = deps.ledger.transition(batch.batchId, 'checked', { inputs: result.inputs });
      return out(entry);
    }
    const counterexample = result.counterexample ?? { expr: '?', vars: {}, before: null, after: null };
    if (refixed) {
      entry = deps.ledger.transition(batch.batchId, 'rejected', { reason: 'behavior-change', counterexample, inputs: result.inputs });
      return out(entry);
    }
    deps.logger.warn('check.counterexample', { batch: batch.batchId, step: 'check', data: counterexample });
    entry = deps.ledger.update(batch.batchId, { counterexample });
    pending = counterexample;
  }

  if (!(await refix(batch, deps, entry, pending))) {
    entry = deps.ledger.transition(batch.batchId, 'rejected', { reason: 'behavior-change', counterexample: pending });
    return out(entry);
  }
  const second = await deps.checker({ batchId: batch.batchId, cwd: deps.git.cwd });
  if (second.differences === 0) {
    entry = deps.ledger.transition(batch.batchId, 'checked', { inputs: second.inputs });
  } else {
    deps.logger.warn('check.counterexample', { batch: batch.batchId, step: 'check', data: second.counterexample ?? null });
    entry = deps.ledger.transition(batch.batchId, 'rejected', {
      reason: 'behavior-change',
      counterexample: second.counterexample ?? pending,
      inputs: second.inputs,
    });
  }
  return out(entry);
}

/** 4. verify: tests, push, PR, gate (the Verifier records pushed / pr_open itself). */
export async function verifyStep(batch: Batch, deps: Pick<BatchDeps, 'ledger' | 'git' | 'verifier'>): Promise<StepOutput> {
  let entry = mustGet(deps.ledger, batch.batchId);
  if (isDone(entry.status)) return out(entry, 'done');
  if (!reached(entry.status, 'checked')) throw new Error(`verify needs a checked batch, ${batch.batchId} is ${entry.status}`);
  await deps.git.checkout(branchName(batch.batchId));
  const outcome = await deps.verifier({ entry, cwd: deps.git.cwd, inputs: entry.inputs ?? 0, ledger: deps.ledger });
  const { status, ...patch } = outcome;
  entry = deps.ledger.transition(batch.batchId, status, patch);
  return out(entry);
}

/** 5. record: the final ledger write and the batch's closing log line. */
export async function recordStep(batch: Batch, deps: BatchDeps): Promise<StepOutput> {
  const entry = mustGet(deps.ledger, batch.batchId);
  if (!isDone(entry.status)) throw new Error(`record found ${batch.batchId} unfinished (${entry.status})`);
  const final = deps.ledger.update(batch.batchId, {});
  deps.logger.info('batch.end', {
    batch: batch.batchId,
    step: 'record',
    data: { status: final.status, reason: final.reason, model: final.model, attempts: final.attempts },
  });
  return out(final);
}

const STEP_FNS: Record<StepName, (batch: Batch, deps: BatchDeps) => Promise<StepOutput>> = {
  triage: triageStep,
  fix: fixStep,
  check: checkStep,
  verify: verifyStep,
  record: recordStep,
};

/**
 * The Omega workflow for one batch: one tool step per stage, logged as
 * step.start / step.end. Omega reports a failed step as text only, so
 * `onError` receives the thrown value itself.
 */
export function buildBatchWorkflow(batch: Batch, deps: BatchDeps, onError?: (error: unknown) => void) {
  const tools = STEPS.map((name) =>
    tool({
      name,
      description: `Cobbler batch step: ${name}`,
      inputSchema: { batchId: 'string' },
      async execute() {
        deps.logger.info('step.start', { batch: batch.batchId, step: name });
        let result: StepOutput;
        try {
          result = await STEP_FNS[name](batch, deps);
        } catch (err) {
          onError?.(err);
          throw err;
        }
        deps.logger.info('step.end', { batch: batch.batchId, step: name, data: { ...result } });
        return { ...result };
      },
    }),
  );
  const wf = defineWorkflow({
    id: WORKFLOW_ID,
    name: 'Cobbler batch',
    steps: tools.map((t) => toolStep(t.name, t, { inputFrom: 'input' })),
  });
  const registry = new ToolRegistry({ validateInput: true });
  for (const t of wf.tools) registry.register(t);
  return { workflow: wf.workflow, registry };
}

/** The step a checkpoint will run next, if any. */
export function stepToResume(checkpoint: Pick<AgentWorkflowCheckpoint, 'phase' | 'nextNodeIds' | 'scheduledNodeIds' | 'completedNodeIds'>): StepName | undefined {
  if (checkpoint.phase === 'finished') return undefined;
  const done = new Set(checkpoint.completedNodeIds);
  const isStep = (id: string): id is StepName => (STEPS as readonly string[]).includes(id);
  return [...checkpoint.nextNodeIds, ...checkpoint.scheduledNodeIds].find((id): id is StepName => isStep(id) && !done.has(id));
}

/** A saved checkpoint this batch can resume from (not finished), if any. */
export function resumableCheckpoint(deps: Pick<BatchDeps, 'checkpoints'>, batchId: string): SavedCheckpoint<AgentWorkflowCheckpoint> | undefined {
  const saved = deps.checkpoints.load<AgentWorkflowCheckpoint>(batchId);
  return saved && saved.workflowId === WORKFLOW_ID && saved.checkpoint.phase !== 'finished' ? saved : undefined;
}

/**
 * Runs the workflow for one batch, or resumes it from its saved checkpoint.
 * Every checkpoint is written atomically as it happens. Returns the final
 * ledger entry; throws when the workflow fails.
 */
export async function runBatch(batch: Batch, deps: BatchDeps): Promise<LedgerEntry> {
  let cause: unknown;
  const { workflow, registry } = buildBatchWorkflow(batch, deps, (err) => (cause = err));
  const runtime = new OmegaRuntime({ tools: registry });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [],
    journal: false,
    subgraphs: false,
    onEvent: (event) => {
      if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
      deps.checkpoints.save({
        batchId: batch.batchId,
        workflowId: event.workflowId,
        workflowRunId: event.workflowRunId,
        savedAt: new Date().toISOString(),
        checkpoint: event.checkpoint,
      });
    },
  });
  const input = { input: { batchId: batch.batchId } };
  const saved = resumableCheckpoint(deps, batch.batchId);
  const result = saved
    ? await runner.resume(workflow, input, { checkpoint: saved.checkpoint, runId: saved.workflowRunId })
    : await runner.run(workflow, input);
  if (result.status !== 'succeeded') {
    if (cause instanceof FixerUnavailableError) throw cause;
    const failed = result.steps.find((s) => s.status === 'failed');
    throw new Error(`Workflow ${result.status} at ${failed?.nodeId ?? '?'}: ${failed?.error ?? 'no error text'}`);
  }
  deps.checkpoints.remove(batch.batchId);
  return mustGet(deps.ledger, batch.batchId);
}
