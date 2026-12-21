import fs from 'node:fs';
import path from 'node:path';

/**
 * A JSON-safe value. Numbers and objects that JSON cannot carry are tagged:
 * `{ $: 'NaN' }`, `{ $: '-0' }`, `{ $: 'undefined' }`, ... The worker decodes
 * them back before evaluating, and encodes every result the same way.
 */
export type Encoded = null | boolean | number | string | Encoded[] | { [key: string]: Encoded };

/** One test input: an expression and the variables it is evaluated with. */
export interface DiffInput {
  expr: string;
  vars: Record<string, Encoded>;
}

export interface HarvestedExpr {
  expr: string;
  /** Free variables of the expression, as reported by the target's own parser. */
  variables: string[];
}

export interface ParserNames {
  functions: { name: string; arity: number }[];
  unaryOps: string[];
  binaryOps: string[];
}

/** A 32-bit FNV-1a hash of a string: the seed for a batch. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small seeded PRNG returning numbers in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tag = (name: string): Encoded => ({ $: name });

/** Edge values for variables and arguments (SPEC: "Differential check"). */
export const EDGE_POOL: readonly Encoded[] = [
  0,
  tag('-0'),
  1,
  -1,
  0.1,
  1e21,
  -1e21,
  2 ** 53,
  tag('NaN'),
  tag('Infinity'),
  tag('-Infinity'),
  '',
  'abc',
  '12',
  null,
  tag('undefined'),
  true,
  [],
  [1, 2],
];

/** Functions whose result changes on every call. */
export const EXCLUDED_FUNCTIONS: ReadonlySet<string> = new Set(['random']);

/** Functions that take a function argument, which the expression itself defines. */
const FUNCTION_TEMPLATES: Record<string, (rng: () => number) => { expr: string; argc: number }> = {
  map: (rng) => ({ expr: `f(a) = ${pickOne(rng, ['a * a', 'a + 1', 'a == 0', 'a > 0'])}; map(f, p0)`, argc: 1 }),
  filter: (rng) => ({ expr: `f(a) = ${pickOne(rng, ['a > 0', 'a == 1', 'a != 0', 'a < 10'])}; filter(f, p0)`, argc: 1 }),
  fold: (rng) => ({ expr: `f(acc, a) = ${pickOne(rng, ['acc + a', 'acc * a', 'acc - a', 'acc > a'])}; fold(f, p0, p1)`, argc: 2 }),
};

function pickOne<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)] as T;
}

/** An edge value, or (one time in four) a seeded random number. */
function pickValue(rng: () => number): Encoded {
  if (rng() < 0.25) {
    return rng() < 0.5 ? Math.round((rng() - 0.5) * 200) : Number(((rng() - 0.5) * 1000).toFixed(4));
  }
  return pickOne(rng, EDGE_POOL);
}

function argVars(rng: () => number, count: number): Record<string, Encoded> {
  const vars: Record<string, Encoded> = {};
  for (let i = 0; i < count; i++) vars[`p${i}`] = pickValue(rng);
  return vars;
}

const isWord = (op: string): boolean => /^[A-Za-z]/.test(op);

type Maker = (rng: () => number) => DiffInput;

function functionMaker(fn: { name: string; arity: number }): Maker {
  const template = FUNCTION_TEMPLATES[fn.name];
  if (template) {
    return (rng) => {
      const t = template(rng);
      return { expr: t.expr, vars: argVars(rng, t.argc) };
    };
  }
  return (rng) => {
    const argc = Math.max(1, fn.arity + pickOne(rng, [0, 0, 0, 1]));
    const args = Array.from({ length: argc }, (_, i) => `p${i}`);
    return { expr: `${fn.name}(${args.join(', ')})`, vars: argVars(rng, argc) };
  };
}

function unaryMaker(op: string): Maker {
  return (rng) => {
    const word = isWord(op);
    const expr = word ? (rng() < 0.5 ? `${op}(p0)` : `${op} p0`) : rng() < 0.5 ? `(${op}p0)` : `(p0${op})`;
    return { expr, vars: argVars(rng, 1) };
  };
}

function binaryMaker(op: string): Maker {
  return (rng) => ({ expr: op === '[' ? 'p0[p1]' : `(p0 ${op} p1)`, vars: argVars(rng, 2) });
}

export interface GenerateOptions {
  seed: number;
  count: number;
  harvested: readonly HarvestedExpr[];
  names: ParserNames;
}

/**
 * Builds the inputs for one batch. The same options always give the same
 * list. Harvested expressions take up to half of `count`; generated calls
 * for every function and operator (round robin) fill the rest. The list is
 * shorter than `count` only when there is nothing to generate from.
 */
export function generateInputs(opts: GenerateOptions): DiffInput[] {
  const rng = mulberry32(opts.seed);
  const inputs: DiffInput[] = [];

  const nondeterministic = new RegExp(`\\b(?:${[...EXCLUDED_FUNCTIONS].join('|')})\\b`);
  const usable = opts.harvested.filter((h) => !nondeterministic.test(h.expr));
  const unique = [...new Map(usable.map((h) => [h.expr, h])).values()].sort((a, b) => (a.expr < b.expr ? -1 : a.expr > b.expr ? 1 : 0));
  for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [unique[i], unique[j]] = [unique[j] as HarvestedExpr, unique[i] as HarvestedExpr];
  }
  const harvestBudget = Math.min(unique.length, Math.floor(opts.count / 2));
  for (const h of unique.slice(0, harvestBudget)) {
    const vars: Record<string, Encoded> = {};
    for (const name of h.variables) vars[name] = pickValue(rng);
    inputs.push({ expr: h.expr, vars });
  }

  const makers: Maker[] = [
    ...opts.names.functions.filter((f) => !EXCLUDED_FUNCTIONS.has(f.name)).map(functionMaker),
    ...opts.names.unaryOps.map(unaryMaker),
    ...opts.names.binaryOps.map(binaryMaker),
  ];
  for (let i = 0; makers.length > 0 && inputs.length < opts.count; i++) {
    inputs.push((makers[i % makers.length] as Maker)(rng));
  }
  return inputs;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };

/** The value of the body of a quoted JavaScript string literal. */
export function unescapeLiteral(body: string): string {
  return body.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, e: string) => {
    if (e.length > 1) return String.fromCharCode(Number.parseInt(e.slice(1), 16));
    return ESCAPES[e] ?? e;
  });
}

const LITERAL_ARG = /(?<!JSON\.)\b(?:evaluate|parse)\(\s*(?:'((?:\\.|[^'\\\r\n])*)'|"((?:\\.|[^"\\\r\n])*)")/g;

/** Expression strings passed to `evaluate(...)` / `parse(...)` in a test file's text. */
export function harvestFromSource(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(LITERAL_ARG)) {
    const body = m[1] ?? m[2];
    if (body !== undefined) found.push(unescapeLiteral(body));
  }
  return found;
}

/** Every distinct expression the target's test files evaluate or parse, sorted. */
export function harvestExpressions(testDir: string): string[] {
  const exprs = new Set<string>();
  if (!fs.existsSync(testDir)) return [];
  const files = fs.readdirSync(testDir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(c|m)?js$/.test(f)).sort();
  for (const f of files) {
    for (const expr of harvestFromSource(fs.readFileSync(path.join(testDir, f), 'utf8'))) {
      if (expr.trim()) exprs.add(expr);
    }
  }
  return [...exprs].sort();
}
