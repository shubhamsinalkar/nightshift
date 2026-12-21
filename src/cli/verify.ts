/**
 * npm run verify -- --batch <id>
 *
 * Verifies a fixed batch: runs the target's tests, pushes fix/<id>, opens one
 * pull request and waits for its quality gate (up to 15 minutes). A fixed
 * batch gets the differential check first; one that is already checked
 * continues from there. A second run opens no second PR, and a batch whose
 * gate was still pending asks the gate again. Use the same ledger as
 * `npm run fix`. Do not run it while a shift is running: both work in the
 * same clone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readBatchesFile } from '../batches.ts';
import { paths, readEnv, runDateFolder, target } from '../config.ts';
import { Gh } from '../gh.ts';
import { Git } from '../git.ts';
import { Ledger } from '../ledger.ts';
import { Logger } from '../log.ts';
import { SonarClient } from '../sonar.ts';
import { createDiffChecker } from '../steps/check.ts';
import { createVerifier, recheckGate } from '../steps/verify.ts';
import { branchName, isDone, verifyStep } from '../workflow.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { batch: { type: 'string' } } });
  const file = readBatchesFile(paths.batches);
  if (!file) throw new Error('No state/batches.json yet: run `npm run scout -- --dry-run` first.');
  const batch = file.batches.find((b) => b.batchId === values.batch);
  if (!batch) {
    throw new Error(`Pass --batch <id>, one of: ${file.batches.map((b) => b.batchId).join(', ')}`);
  }
  const id = batch.batchId;

  const envFile = path.join(paths.root, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = readEnv();

  const startedAt = new Date();
  const logger = new Logger({
    file: path.join(runDateFolder(startedAt), 'log.jsonl'),
    runId: `verify-${startedAt.toISOString().replace(/[:.]/g, '-')}`,
  });

  const shiftLedger = new Ledger(paths.ledger);
  const ledger = shiftLedger.get(id) ? shiftLedger : new Ledger(paths.manualLedger);
  let entry = ledger.get(id);
  if (!entry) throw new Error(`${id} is in no ledger yet: run \`npm run fix -- --batch ${id}\` first.`);

  const git = new Git(paths.target);
  const sonar = new SonarClient({ token: env.SONAR_TOKEN });

  if (entry.status === 'gate_pending') {
    entry = await recheckGate(entry, ledger, sonar);
  } else if (!isDone(entry.status)) {
    if (entry.status === 'planned' || entry.status === 'branched') {
      throw new Error(`${id} is ${entry.status}: run \`npm run fix -- --batch ${id}\` first.`);
    }
    if (entry.status === 'fixed') {
      await git.checkout(branchName(id));
      const result = await createDiffChecker()({ batchId: id, cwd: paths.target });
      if (result.differences > 0) {
        console.log(JSON.stringify(result, null, 2));
        throw new Error(`Not verifying ${id}: the differential check found ${result.differences} difference(s).`);
      }
      entry = ledger.transition(id, 'checked', { inputs: result.inputs });
    }
    const verifier = createVerifier({ logger, pr: new Gh(target.repo), gate: sonar, baseBranch: target.defaultBranch });
    await verifyStep(batch, { ledger, git, verifier });
    entry = ledger.get(id) ?? entry;
  }

  console.log(`${id}: ${entry.status}${entry.reason ? ` (${entry.reason})` : ''}`);
  if (entry.prUrl) console.log(`PR: ${entry.prUrl}`);
  const gate =
    entry.status === 'kept' ? 'OK' : entry.status === 'gate_pending' ? 'still pending' : entry.reason === 'gate' ? 'ERROR' : 'not reached';
  console.log(`Quality gate: ${gate}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
