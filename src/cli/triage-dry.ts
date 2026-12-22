/**
 * npm run triage-dry
 *
 * Dry triage: asks the Scout (Groq only) to tag every batch of
 * state/batches.json that is not finished, and prints the verdicts.
 * Calls no Fixer, writes no ledger, touches no branch. Its log goes to a temp folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGroqScout, TRIAGE_INSTRUCTIONS } from '../agents/scout.ts';
import { readBatchesFile } from '../batches.ts';
import { paths, readEnv, target } from '../config.ts';
import { Git } from '../git.ts';
import { Ledger } from '../ledger.ts';
import { Logger } from '../log.ts';
import { makeTriage } from '../shift.ts';
import { SonarClient } from '../sonar.ts';

async function main(): Promise<void> {
  const envFile = path.join(paths.root, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = readEnv();
  if (!env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is not set (see .env.example)');
  const file = readBatchesFile(paths.batches);
  if (!file) throw new Error('No state/batches.json yet.');

  const ledger = new Ledger(paths.ledger);
  const open = file.batches.filter((b) => {
    const s = ledger.get(b.batchId)?.status;
    return s === undefined || s === 'planned';
  });
  const logger = new Logger({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'triage-dry-')), 'log.jsonl'), runId: 'triage-dry' });
  const triage = makeTriage(
    new SonarClient({ token: env.SONAR_TOKEN }),
    new Git(paths.target),
    logger,
    target.defaultBranch,
    createGroqScout({ apiKey: env.GROQ_API_KEY, instructions: TRIAGE_INSTRUCTIONS }),
  );

  console.log(`Dry triage of ${open.length} batch(es); no Fixer is called.\n`);
  for (const batch of open) {
    const r = await triage(batch);
    console.log(`== ${batch.batchId} (${batch.ruleKey}, ${batch.file}, ${batch.issues.length} issues) source=${r.source}${r.fallbackReason ? ` (${r.fallbackReason})` : ''}`);
    for (const t of r.tags) console.log(`   ${t.verdict.padEnd(21)} ${t.issueKey}: ${t.reason}`);
    const fix = r.tags.filter((t) => t.verdict === 'fix').length;
    console.log(`   -> ${fix > 0 ? `would run the Fixer for ${fix} issue(s)` : 'would be skipped'}\n`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
