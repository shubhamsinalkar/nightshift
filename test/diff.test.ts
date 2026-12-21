import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compareResults, differentialCheck, evaluateAll } from '../src/diff/run.ts';
import {
  type DiffInput,
  EDGE_POOL,
  generateInputs,
  harvestExpressions,
  harvestFromSource,
  hashSeed,
  mulberry32,
  type ParserNames,
  unescapeLiteral,
} from '../src/diff/inputs.ts';
import { createDiffChecker } from '../src/steps/check.ts';
import { makeTargetRepo } from './fixtures/target.ts';
import { bundleSource, HARVESTED_TESTS, writeCopy } from './fixtures/parser-copy.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const NAMES: ParserNames = {
  functions: [
    { name: 'isnan', arity: 1 },
    { name: 'abs', arity: 1 },
    { name: 'random', arity: 0 },
    { name: 'map', arity: 2 },
    { name: 'fold', arity: 3 },
    { name: 'min', arity: 0 },
  ],
  unaryOps: ['-', '!', 'not'],
  binaryOps: ['+', 'and', '['],
};

describe('seeding', () => {
  it('hashSeed is a stable 32-bit number', () => {
    expect(hashSeed('S7773__functions')).toBe(hashSeed('S7773__functions'));
    expect(hashSeed('S7773__functions')).not.toBe(hashSeed('S7773__functions__p2'));
    const h = hashSeed('x');
    expect(Number.isInteger(h) && h >= 0 && h < 2 ** 32).toBe(true);
  });

  it('mulberry32 gives the same stream for the same seed, in [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const first = Array.from({ length: 50 }, () => a());
    expect(first).toEqual(Array.from({ length: 50 }, () => b()));
    expect(first.every((n) => n >= 0 && n < 1)).toBe(true);
    expect(first).not.toEqual(Array.from({ length: 50 }, mulberry32(43)));
  });
});

describe('generateInputs', () => {
  const harvested = ['isnan(x)', 'abs(y)', 'a + b', 'random()', '2 * random(1)'].map((expr) => ({ expr, variables: expr.match(/\b[xyab]\b/g) ?? [] }));
  const make = (seed: number, count = 300) => generateInputs({ seed, count, harvested, names: NAMES });

  it('gives the same inputs for the same seed, and others for another seed', () => {
    expect(make(hashSeed('batch-1'))).toEqual(make(hashSeed('batch-1')));
    expect(make(hashSeed('batch-1'))).not.toEqual(make(hashSeed('batch-2')));
  });

  it('returns exactly `count` inputs', () => {
    expect(make(1, 2000)).toHaveLength(2000);
    expect(make(1, 7)).toHaveLength(7);
  });

  it('leaves out random, in the generated calls and in harvested expressions', () => {
    const inputs = make(5, 1000);
    expect(inputs.filter((i) => /\brandom\b/.test(i.expr))).toEqual([]);
    expect(inputs.some((i) => i.expr === 'isnan(x)')).toBe(true);
  });

  it('covers every function, unary and binary operator', () => {
    const exprs = make(9, 600).map((i) => i.expr);
    for (const needle of ['isnan(', 'abs(', 'min(', '(-p0)', '!', 'not', '+ p1', 'and', 'p0[p1]']) {
      expect(exprs.some((e) => e.includes(needle)), needle).toBe(true);
    }
  });

  it('defines the function argument of map, fold and filter inside the expression', () => {
    const inputs = generateInputs({ seed: 3, count: 200, harvested: [], names: { ...NAMES, functions: [...NAMES.functions, { name: 'filter', arity: 2 }] } });
    expect(inputs.some((i) => /^f\(a\) = .+; map\(f, p0\)$/.test(i.expr))).toBe(true);
    expect(inputs.some((i) => /^f\(acc, a\) = .+; fold\(f, p0, p1\)$/.test(i.expr))).toBe(true);
    expect(inputs.some((i) => /^f\(a\) = .+; filter\(f, p0\)$/.test(i.expr))).toBe(true);
  });

  it('draws variables from the edge pool or seeded random numbers', () => {
    const inputs = make(11, 500);
    const pool = new Set(EDGE_POOL.map((v) => JSON.stringify(v)));
    const values = inputs.flatMap((i) => Object.values(i.vars));
    expect(values.length).toBeGreaterThan(500);
    const outside = values.filter((v) => !pool.has(JSON.stringify(v)));
    expect(outside.every((v) => typeof v === 'number' && Number.isFinite(v))).toBe(true);
    expect(outside.length).toBeGreaterThan(0);
    for (const tagged of ['-0', 'NaN', 'Infinity', '-Infinity', 'undefined']) {
      expect(values.some((v) => JSON.stringify(v) === JSON.stringify({ $: tagged })), tagged).toBe(true);
    }
  });

  it('takes at most half of the budget from harvested expressions', () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ expr: `x + ${i}`, variables: ['x'] }));
    const inputs = generateInputs({ seed: 1, count: 100, harvested: many, names: NAMES });
    expect(inputs.filter((i) => i.expr.startsWith('x + '))).toHaveLength(50);
    expect(inputs).toHaveLength(100);
  });

  it('is empty when there is nothing to generate from', () => {
    expect(generateInputs({ seed: 1, count: 50, harvested: [], names: { functions: [], unaryOps: [], binaryOps: [] } })).toEqual([]);
  });
});

describe('harvesting expressions from test files', () => {
  it('reads string literals passed to evaluate() and parse(), single or double quoted', () => {
    const source = [
      "assert.strictEqual(Parser.evaluate('2 ^ x', { x: 3 }), 8);",
      'parser.parse("a + b");',
      "evaluate('it\\'s')",
      "const parsed = JSON.parse('{\"a\": 1}');",
      'parser.evaluate(someVariable);',
      "parser.parse('a' + 'b');",
    ].join('\n');
    expect(harvestFromSource(source)).toEqual(['2 ^ x', 'a + b', "it's", 'a']);
  });

  it('unescapes string literals', () => {
    expect(unescapeLiteral('a\\nb\\t\\u0041\\x42\\\\')).toBe('a\nb\tAB\\');
  });

  it('collects distinct expressions from every test file, sorted', () => {
    const dir = makeTempDir();
    try {
      fs.mkdirSync(path.join(dir, 'lib'));
      fs.writeFileSync(path.join(dir, 'b.js'), "Parser.evaluate('b'); Parser.evaluate('a');");
      fs.writeFileSync(path.join(dir, 'lib', 'c.js'), "parser.parse('a'); parser.parse('c');");
      fs.writeFileSync(path.join(dir, 'notes.txt'), "evaluate('ignored')");
      expect(harvestExpressions(dir)).toEqual(['a', 'b', 'c']);
      expect(harvestExpressions(path.join(dir, 'missing'))).toEqual([]);
    } finally {
      removeDir(dir);
    }
  });
});

describe('compareResults', () => {
  const inputs: DiffInput[] = [0, 1, 2, 3, 4, 5].map((i) => ({ expr: `e${i}`, vars: { x: i } }));
  const compare = (before: unknown[], after: unknown[]) => compareResults(inputs.slice(0, before.length), before as never, after as never);

  it('counts no difference for identical results, NaN and arrays included', () => {
    expect(compare([{ $: 'NaN' }, [1, [2]], 'a', null], [{ $: 'NaN' }, [1, [2]], 'a', null])).toEqual({ differences: 0 });
  });

  it('tells 0 from -0, undefined from null, and a string from a number', () => {
    expect(compare([0, { $: 'undefined' }, '1'], [{ $: '-0' }, null, 1]).differences).toBe(3);
  });

  it('compares errors by class and message', () => {
    const e = (name: string, message: string) => ({ $: 'throws', name, message });
    expect(compare([e('Error', 'a')], [e('Error', 'a')]).differences).toBe(0);
    expect(compare([e('Error', 'a')], [e('TypeError', 'a')]).differences).toBe(1);
    expect(compare([e('Error', 'a')], [e('Error', 'b')]).differences).toBe(1);
  });

  it('returns the first difference as the counterexample', () => {
    const result = compare([1, 2, 3, 4], [1, 9, 3, 8]);
    expect(result.differences).toBe(2);
    expect(result.counterexample).toEqual({ expr: 'e1', vars: { x: 1 }, before: 2, after: 9 });
  });
});

describe('differential check on fixture copies', () => {
  let dir: string;
  const oldBody = 'return isNaN(x);';
  beforeEach(() => {
    dir = makeTempDir();
  });
  afterEach(() => removeDir(dir));

  const check = async (newBody: string, batchId = 'S7773__fixture') => {
    writeCopy(path.join(dir, 'base'), oldBody, HARVESTED_TESTS);
    writeCopy(path.join(dir, 'new'), newBody);
    return differentialCheck({ batchId, baseDir: path.join(dir, 'base'), newDir: path.join(dir, 'new'), entry: 'dist/bundle.js', count: 600 });
  };

  it('isNaN -> Number.isNaN returns a counterexample', async () => {
    const result = await check('return Number.isNaN(x);');
    expect(result.inputs).toBe(600);
    expect(result.differences).toBeGreaterThan(0);
    expect(result.counterexample?.expr).toMatch(/^isnan\(/);
    // isNaN coerces its argument, Number.isNaN does not: a non-number gives different answers.
    const { vars, before, after } = result.counterexample as NonNullable<typeof result.counterexample>;
    expect([vars.p0, before, after]).toEqual([expect.anything(), true, false]);
  }, 30_000);

  it('a pure rename returns 0 differences', async () => {
    const result = await check('const value = x; return isNaN(value);');
    expect(result).toEqual({ inputs: 600, differences: 0 });
  }, 30_000);

  it('gives the same verdict on a second run (the same seed gives the same inputs)', async () => {
    const first = await check('return Number.isNaN(x);');
    const second = await check('return Number.isNaN(x);');
    expect(second).toEqual(first);
  }, 60_000);

  it('does not count random() as a difference', async () => {
    const result = await check('const value = x; return isNaN(value);');
    expect(result.differences).toBe(0);
    writeCopy(path.join(dir, 'probe'), oldBody);
    const [out] = await evaluateAll({ dir: path.join(dir, 'probe'), entry: 'dist/bundle.js' }, [{ expr: 'random()', vars: {} }]);
    expect(typeof out).toBe('number');
  }, 30_000);

  it('reports a thrown error as a result, not a crash, and compares it', async () => {
    writeCopy(path.join(dir, 'a'), oldBody);
    const [out] = await evaluateAll({ dir: path.join(dir, 'a'), entry: 'dist/bundle.js' }, [{ expr: 'nothing(p0)', vars: { p0: 1 } }]);
    expect(out).toEqual({ $: 'throws', name: 'Error', message: 'undefined function: nothing' });
  }, 30_000);

  it('fails clearly when a copy has no entry point', async () => {
    writeCopy(path.join(dir, 'a'), oldBody);
    await expect(evaluateAll({ dir: path.join(dir, 'a'), entry: 'dist/missing.js' }, [])).rejects.toThrow(/Check worker/);
  }, 30_000);

  it('stops an input that never returns instead of hanging', async () => {
    writeCopy(path.join(dir, 'a'), 'while (true) {}');
    const [out] = await evaluateAll({ dir: path.join(dir, 'a'), entry: 'dist/bundle.js' }, [{ expr: 'isnan(p0)', vars: { p0: 1 } }], 200);
    expect(out).toEqual({ $: 'timeout' });
  }, 30_000);
});

describe('createDiffChecker (git worktree, rebuild)', () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir();
  });
  afterEach(() => removeDir(dir));

  /** "Builds" a copy from its src/impl.js, which holds the body of isnan(x). */
  const build = async (copy: string): Promise<void> => {
    const body = fs.readFileSync(path.join(copy, 'src', 'impl.js'), 'utf8');
    writeCopy(copy, body);
  };

  it('compares master in work/base with the batch branch, rebuilding both', async () => {
    const repo = path.join(dir, 'clone');
    const git = await makeTargetRepo(repo, { 'src/impl.js': 'return isNaN(x);', 'test/functions.js': HARVESTED_TESTS['test/functions.js'] as string });
    const baseDir = path.join(dir, 'work', 'base');
    const checker = createDiffChecker({ baseDir, build, inputs: 400 });

    await git.raw(['checkout', '-b', 'fix/rename']);
    fs.writeFileSync(path.join(repo, 'src', 'impl.js'), 'const value = x; return isNaN(value);');
    await git.raw(['commit', '-am', 'rename']);
    expect(await checker({ batchId: 'rename', cwd: repo })).toEqual({ inputs: 400, differences: 0 });
    expect(fs.existsSync(path.join(baseDir, '.git'))).toBe(true);

    await git.raw(['checkout', '-b', 'fix/behavior', 'master']);
    fs.writeFileSync(path.join(repo, 'src', 'impl.js'), 'return Number.isNaN(x);');
    await git.raw(['commit', '-am', 'change']);
    const changed = await checker({ batchId: 'behavior', cwd: repo });
    expect(changed.inputs).toBe(400);
    expect(changed.differences).toBeGreaterThan(0);
    expect(changed.counterexample?.expr).toMatch(/^isnan\(/);

    // master stays checkable in the clone: the worktree is detached.
    await git.raw(['checkout', 'master']);
  }, 60_000);
});

it('the fixture bundle is plain CommonJS', () => {
  expect(bundleSource('return 1;')).toContain('module.exports');
});
