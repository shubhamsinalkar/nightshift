/**
 * npm run scout -- [--dry-run] [--refresh]
 *
 * Builds state/batches.json once: fetches the open SonarQube issues, groups
 * them into batches and lets the Scout order them (fewest issues first when
 * the Scout is unavailable). A later run reuses the file unless --refresh.
 * The ledger is never touched: only the shift loop plans batches, so
 * --dry-run changes nothing. Between shifts the file carries no runId, and
 * the next shift rebuilds it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createGroqScout, logCalls } from '../agents/scout.ts';
import { buildBatchesFile } from '../plan.ts';
import { loadOrBuildBatches, summarizeBatches } from '../batches.ts';
import { paths, readEnv, runDateFolder } from '../config.ts';
import { Logger } from '../log.ts';
import { openShift, readShiftState } from '../shift.ts';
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

  // During a shift, the file and the log lines belong to that shift.
  const { state, resumed: inShift } = openShift(readShiftState(paths.shift), new Date(), 0);
  let logger: Logger | undefined;
  const log: Pick<Logger, 'log'> = {
    log: (level, event, fields) => {
      logger ??= new Logger({
        file: path.join(runDateFolder(new Date(state.startedAt)), 'log.jsonl'),
        runId: inShift ? state.runId : state.runId.replace(/^shift-/, 'scout-'),
      });
      return logger.log(level, event, fields);
    },
  };

  let calls = 0;
  const { data, reused } = await loadOrBuildBatches(
    paths.batches,
    async () => {
      const built = await buildBatchesFile({
        sonar: new SonarClient({ token: env.SONAR_TOKEN }),
        ask: env.GROQ_API_KEY ? logCalls(createGroqScout({ apiKey: env.GROQ_API_KEY }), log) : undefined,
      });
      calls = built.calls;
      return built.data;
    },
    { refresh: values.refresh, runId: inShift ? state.runId : undefined },
  );

  console.log(summarizeBatches(data, reused));
  console.log(`\nScout calls this run: ${calls}`);
  console.log(`File: ${paths.batches}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
