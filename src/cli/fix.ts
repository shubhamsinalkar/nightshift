/**
 * npm run fix -- --batch <id>
 *
 * Triages one batch of state/batches.json and fixes it through Tirion, as one
 * `[cobbler <id>]` commit on fix/<id> in work/expr-eval. A later run makes no
 * Tirion call. A batch a shift already planned uses the shift's ledger; any
 * other is recorded in state/manual/ledger.json, as only the shift loop plans
 * batches in state/ledger.json. Do not run it while a shift is running: both
 * work in the same clone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createGroqScout, TRIAGE_INSTRUCTIONS } from '../agents/scout.ts';
import { readBatchesFile } from '../batches.ts';
import { CheckpointStore } from '../checkpoints.ts';
import { paths, readEnv, runDateFolder, target } from '../config.ts';
import { Git } from '../git.ts';
import { Ledger } from '../ledger.ts';
import { Logger } from '../log.ts';
import { reapOrphan } from '../orphan.ts';
import { makeTriage, ruleSummary } from '../shift.ts';
import { SonarClient } from '../sonar.ts';
import { stubChecker } from '../steps/check.ts';
import { createTirionFixer, FixerUnavailableError } from '../steps/fix.ts';
import { stubVerifier } from '../steps/verify.ts';
import { createTirionCall } from '../tirion.ts';
import { type BatchDeps, branchName, commitMarker, fixStep, triageStep } from '../workflow.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { batch: { type: 'string' } } });
  const file = readBatchesFile(paths.batches);
  if (!file) throw new Error('No state/batches.json yet: run `npm run scout -- --dry-run` first.');
  const batch = file.batches.find((b) => b.batchId === values.batch);
  if (!batch) {
    throw new Error(`Pass --batch <id>, one of: ${file.batches.map((b) => b.batchId).join(', ')}`);
  }

  // .env also reaches Tirion: the backup profile reads GEMINI_API_KEY from it.
  const envFile = path.join(paths.root, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = readEnv();

  const startedAt = new Date();
  const logger = new Logger({
    file: path.join(runDateFolder(startedAt), 'log.jsonl'),
    runId: `fix-${startedAt.toISOString().replace(/[:.]/g, '-')}`,
  });
  const orphan = await reapOrphan(paths.fixerPid);
  if (orphan !== undefined) logger.warn('fixer.orphan_killed', { data: { pid: orphan } });

  const shiftLedger = new Ledger(paths.ledger);
  const ledger = shiftLedger.get(batch.batchId) ? shiftLedger : new Ledger(paths.manualLedger);
  ledger.plan([batch]);

  const sonar = new SonarClient({ token: env.SONAR_TOKEN });
  const git = new Git(paths.target);
  let calls = 0;
  const tirion = createTirionCall({ pidFile: paths.fixerPid });
  const ask = env.GROQ_API_KEY
    ? createGroqScout({ apiKey: env.GROQ_API_KEY, instructions: TRIAGE_INSTRUCTIONS })
    : undefined;
  const deps: BatchDeps = {
    ledger,
    logger,
    git,
    baseBranch: target.defaultBranch,
    checkpoints: new CheckpointStore(paths.checkpoints),
    triage: makeTriage(sonar, git, logger, target.defaultBranch, ask),
    fixer: createTirionFixer({
      logger,
      describeRule: (ruleKey) => ruleSummary(sonar, ruleKey),
      pidFile: paths.fixerPid,
      call: (request) => {
        calls++;
        return tirion(request);
      },
      // A manual run reports a limit instead of sleeping until it resets.
      deadline: startedAt.getTime(),
    }),
    checker: stubChecker,
    verifier: stubVerifier,
  };

  const triaged = await triageStep(batch, deps);
  const result = triaged.status === 'skipped' ? triaged : await fixStep(batch, deps);

  console.log(`${batch.batchId}: ${result.status}${result.note ? ` (${result.note})` : ''}`);
  console.log(`Tirion calls this run: ${calls}`);
  const branch = branchName(batch.batchId);
  if (await git.branchExists(branch)) {
    const commits = await git.commitsSince(target.defaultBranch, branch);
    for (const subject of commits.filter((s) => s.includes(commitMarker(batch.batchId)))) {
      console.log(`Commit on ${branch}: ${subject}`);
    }
  }
}

main().catch((err: unknown) => {
  if (err instanceof FixerUnavailableError) console.error(err.message);
  else console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
