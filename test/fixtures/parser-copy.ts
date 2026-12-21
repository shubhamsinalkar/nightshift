import fs from 'node:fs';
import path from 'node:path';

/**
 * A tiny stand-in for the target's built bundle (`dist/bundle.js`, CommonJS):
 * a `Parser` with `functions`, `unaryOps`, `binaryOps`, `parse().variables()`
 * and `evaluate()`. It understands only the shapes the generator writes:
 * `fn(p0, p1)`, `(-p0)` and `(p0 + p1)`.
 *
 * `isnanBody` is the source of the body of function `isnan(x)`, the one thing
 * the fixture batches change.
 */
export function bundleSource(isnanBody: string): string {
  return `
'use strict';
class Parser {
  constructor() {
    this.functions = {
      isnan: function (x) { ${isnanBody} },
      abs: function (x) { return Math.abs(x); },
      random: function () { return Math.random(); },
    };
    this.unaryOps = { '-': function (x) { return -x; } };
    this.binaryOps = { '+': function (a, b) { return a + b; } };
  }
  parse(expr) {
    const names = Object.keys(this.functions);
    return { variables: () => [...new Set(expr.match(/[A-Za-z_]\\w*/g) || [])].filter((n) => !names.includes(n)) };
  }
  evaluate(expr, vars) {
    const value = (name) => {
      if (/^-?\\d+(\\.\\d+)?$/.test(name)) return Number(name);
      if (!vars || !(name in vars)) throw new Error('undefined variable: ' + name);
      return vars[name];
    };
    let m = /^([A-Za-z_]\\w*)\\((.*)\\)$/.exec(expr);
    if (m) {
      const fn = this.functions[m[1]];
      if (!fn) throw new Error('undefined function: ' + m[1]);
      return fn(...(m[2] ? m[2].split(',').map((s) => value(s.trim())) : []));
    }
    m = /^\\(-(\\w+)\\)$/.exec(expr);
    if (m) return this.unaryOps['-'](value(m[1]));
    m = /^\\((\\w+) \\+ (\\w+)\\)$/.exec(expr);
    if (m) return this.binaryOps['+'](value(m[1]), value(m[2]));
    throw new Error('parse error: ' + expr);
  }
}
module.exports = { Parser };
`;
}

/** Writes a fixture copy: `dist/bundle.js` plus test files to harvest expressions from. */
export function writeCopy(dir: string, isnanBody: string, testFiles: Record<string, string> = {}): void {
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'bundle.js'), bundleSource(isnanBody));
  for (const [rel, text] of Object.entries(testFiles)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

export const HARVESTED_TESTS: Record<string, string> = {
  'test/functions.js': "Parser.evaluate('isnan(x)', { x: 1 });\nparser.parse(\"abs(y)\");\nJSON.parse('{\"a\": 1}');\nParser.evaluate('random()');\n",
};
