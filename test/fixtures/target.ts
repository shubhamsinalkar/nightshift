import fs from 'node:fs';
import path from 'node:path';
import type { Batch, BatchesFile } from '../../src/batches.ts';
import { Git } from '../../src/git.ts';

export const FIXTURE_FILES: Record<string, string> = {
  'src/alpha.js': 'export function alpha(x) {\n  return isNaN(x);\n}\n',
  'src/beta.js': 'export function beta(x) {\n  return parseInt(x);\n}\n',
  'src/gamma.js': 'export function gamma(x) {\n  return parseFloat(x);\n}\n',
  'test/alpha.js': '// tests are never staged by Cobbler\n',
};

/** A git repo on `master` with FIXTURE_FILES committed, standing in for the target. */
export async function makeTargetRepo(dir: string, files: Record<string, string> = FIXTURE_FILES): Promise<Git> {
  fs.mkdirSync(dir, { recursive: true });
  const git = new Git(dir);
  await git.raw(['init', '--initial-branch=master']);
  await git.raw(['config', 'user.name', 'Cobbler Test']);
  await git.raw(['config', 'user.email', 'cobbler-test@example.invalid']);
  await git.raw(['config', 'commit.gpgsign', 'false']);
  await git.raw(['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  await git.raw(['add', '-A']);
  await git.raw(['commit', '-m', 'init']);
  return git;
}

export function fixtureBatch(name: string, issues: number): Batch {
  const list = Array.from({ length: issues }, (_, i) => ({ key: `${name}-${i + 1}`, line: i + 1, message: `issue ${i + 1}` }));
  return {
    batchId: `S7773__${name}`,
    rule: 'S7773',
    ruleKey: 'javascript:S7773',
    file: `src/${name}.js`,
    issueKeys: list.map((i) => i.key),
    issues: list,
  };
}

export function fixtureBatchesFile(): BatchesFile {
  return {
    version: 1,
    createdAt: '2026-12-20T22:00:00.000Z',
    orderedBy: 'fallback',
    fallbackReason: 'fixture',
    ignoredIssues: 0,
    batches: [fixtureBatch('alpha', 1), fixtureBatch('beta', 2), fixtureBatch('gamma', 3)],
  };
}
