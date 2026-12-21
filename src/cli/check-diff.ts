/**
 * npm run check-diff -- --batch <id>
 *
 * Runs the differential check for the batch's branch fix/<id> in
 * work/expr-eval against master (work/base) and prints
 * `{ inputs, differences }`, plus the first counterexample when there is one.
 * Checks out the branch in the clone, so do not run it while a shift runs.
 */
import { parseArgs } from 'node:util';
import { branchName } from '../workflow.ts';
import { paths, target } from '../config.ts';
import { Git } from '../git.ts';
import { createDiffChecker } from '../steps/check.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { batch: { type: 'string' } } });
  if (!values.batch) throw new Error('Pass --batch <id>, e.g. --batch S7773__functions');
  const branch = branchName(values.batch);
  const git = new Git(paths.target);
  if (!(await git.branchExists(branch))) {
    throw new Error(`No branch ${branch} in ${paths.target}: run \`npm run fix -- --batch ${values.batch}\` first.`);
  }
  await git.checkout(branch);

  const check = createDiffChecker({ baseBranch: target.defaultBranch });
  const result = await check({ batchId: values.batch, cwd: paths.target });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  process.exitCode = 1;
});
