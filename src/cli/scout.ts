/**
 * npm run scout -- [--dry-run] [--refresh]
 *
 * Builds state/batches.json once: fetches the open SonarQube issues, groups
 * them into batches and lets the Scout order them (fewest issues first when
 * the Scout is unavailable). A later run reuses the file unless --refresh.
 * Without --dry-run the batches are also added to the ledger as `planned`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createGroqScout } from '../agents/scout.ts';
import { buildBatchesFile } from '../plan.ts';
import { loadOrBuildBatches, summarizeBatches } from '../batches.ts';
import { paths, readEnv } from '../config.ts';
import { Ledger } from '../ledger.ts';
import { SonarClient } from '../sonar.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      refresh: { type: 'boolean', default: false },
    },
  });

  const envFile = path.join(paths.root, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const env = readEnv();

  let calls = 0;
  const { data, reused } = await loadOrBuildBatches(
    paths.batches,
    async () => {
      const built = await buildBatchesFile({
        sonar: new SonarClient({ token: env.SONAR_TOKEN }),
        ask: env.GROQ_API_KEY ? createGroqScout({ apiKey: env.GROQ_API_KEY }) : undefined,
      });
      calls = built.calls;
      return built.data;
    },
    { refresh: values.refresh },
  );

  console.log(summarizeBatches(data, reused));
  console.log(`\nScout calls this run: ${calls}`);
  console.log(`File: ${paths.batches}`);

  if (values['dry-run']) {
    console.log('Dry run: ledger not touched.');
    return;
  }
  const ledger = new Ledger(paths.ledger);
  const before = ledger.all().length;
  ledger.plan(data.batches);
  console.log(`Ledger: ${ledger.all().length - before} batch(es) added as planned.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
