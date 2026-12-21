// Differential-check worker. One process loads ONE copy of the target, so the
// old and the new code never share a module cache.
//
//   node worker.mjs <copyDir> <entry>      JSON request on stdin, JSON answer on stdout
//
// Requests:
//   { mode: 'describe', exprs: string[] }  -> { functions, unaryOps, binaryOps, exprs }
//   { mode: 'eval', inputs, timeoutMs }    -> { results: Encoded[] }
//
// Plain JavaScript (no TypeScript) so `node` can run it without a loader.
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

const [copyDir, entry] = process.argv.slice(2);
if (!copyDir || !entry) {
  console.error('usage: worker.mjs <copyDir> <entry>');
  process.exit(2);
}

/** Values JSON cannot carry travel as `{ $: <name> }`. */
function encode(value, depth = 0) {
  if (value === undefined) return { $: 'undefined' };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $: 'NaN' };
    if (value === Infinity) return { $: 'Infinity' };
    if (value === -Infinity) return { $: '-Infinity' };
    if (Object.is(value, -0)) return { $: '-0' };
    return value;
  }
  if (typeof value === 'bigint') return { $: 'bigint', value: String(value) };
  if (typeof value === 'function') return { $: 'function' };
  if (typeof value === 'symbol') return { $: 'symbol' };
  if (depth > 8) return { $: 'too-deep' };
  if (Array.isArray(value)) return Array.from(value, (item) => encode(item, depth + 1));
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = encode(value[key], depth + 1);
  return out;
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    switch (value.$) {
      case 'NaN':
        return Number.NaN;
      case 'Infinity':
        return Number.POSITIVE_INFINITY;
      case '-Infinity':
        return Number.NEGATIVE_INFINITY;
      case '-0':
        return -0;
      case 'undefined':
        return undefined;
      default: {
        const out = {};
        for (const key of Object.keys(value)) out[key] = decode(value[key]);
        return out;
      }
    }
  }
  return value;
}

// A hanging input (an endless loop in the old or the new code) must not hang
// the check: vm's timeout stops any synchronous JavaScript running under it.
const sandbox = vm.createContext({ run: null });
const guarded = new vm.Script('run()');
function withTimeout(fn, timeoutMs) {
  sandbox.run = fn;
  return guarded.runInContext(sandbox, { timeout: timeoutMs });
}

function describeError(err) {
  if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { $: 'timeout' };
  const name = err && err.constructor ? err.constructor.name : typeof err;
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  return { $: 'throws', name, message };
}

function evaluateOne(Parser, input, timeoutMs) {
  try {
    const vars = decode(input.vars);
    return encode(withTimeout(() => new Parser().evaluate(input.expr, vars), timeoutMs));
  } catch (err) {
    return describeError(err);
  }
}

function describeParser(Parser, exprs) {
  const parser = new Parser();
  const names = (obj) => Object.keys(obj ?? {});
  return {
    functions: names(parser.functions).map((name) => ({ name, arity: parser.functions[name].length })),
    unaryOps: names(parser.unaryOps),
    binaryOps: names(parser.binaryOps),
    exprs: exprs.map((expr) => {
      try {
        return { expr, variables: parser.parse(expr).variables() };
      } catch {
        return { expr, variables: [] };
      }
    }),
  };
}

async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main() {
  const request = JSON.parse(await readStdin());
  const require = createRequire(import.meta.url);
  const loaded = require(path.resolve(copyDir, entry));
  const Parser = loaded.Parser ?? loaded.default?.Parser;
  if (typeof Parser !== 'function') throw new Error(`${entry} in ${copyDir} exports no Parser`);

  let answer;
  if (request.mode === 'describe') {
    answer = describeParser(Parser, request.exprs ?? []);
  } else if (request.mode === 'eval') {
    answer = { results: request.inputs.map((input) => evaluateOne(Parser, input, request.timeoutMs ?? 2000)) };
  } else {
    throw new Error(`unknown mode ${request.mode}`);
  }
  await new Promise((resolve) => process.stdout.write(JSON.stringify(answer), resolve));
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});
