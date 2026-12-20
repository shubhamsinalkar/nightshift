import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogLine {
  ts: string;
  runId: string;
  pid: number;
  event: string;
  batch?: string;
  step?: string;
  level: LogLevel;
  data?: unknown;
}

export interface LogFields {
  batch?: string;
  step?: string;
  data?: unknown;
}

export interface LoggerOptions {
  /** Path of the JSONL file, e.g. runs/<date>/log.jsonl. */
  file: string;
  runId: string;
  /** Injectable clock for tests. */
  now?: () => Date;
  pid?: number;
}

/**
 * Append-only JSONL logger. Each call appends one line and flushes it to disk
 * before returning, so a crash right after a log call never loses that line.
 */
export class Logger {
  readonly file: string;
  readonly runId: string;
  private readonly now: () => Date;
  private readonly pid: number;

  constructor(opts: LoggerOptions) {
    this.file = opts.file;
    this.runId = opts.runId;
    this.now = opts.now ?? (() => new Date());
    this.pid = opts.pid ?? process.pid;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  log(level: LogLevel, event: string, fields: LogFields = {}): LogLine {
    const line: LogLine = {
      ts: this.now().toISOString(),
      runId: this.runId,
      pid: this.pid,
      event,
      level,
    };
    if (fields.batch !== undefined) line.batch = fields.batch;
    if (fields.step !== undefined) line.step = fields.step;
    if (fields.data !== undefined) line.data = fields.data;

    const fd = fs.openSync(this.file, 'a');
    try {
      fs.writeSync(fd, `${JSON.stringify(line)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return line;
  }

  info(event: string, fields?: LogFields): LogLine {
    return this.log('info', event, fields);
  }

  warn(event: string, fields?: LogFields): LogLine {
    return this.log('warn', event, fields);
  }

  error(event: string, fields?: LogFields): LogLine {
    return this.log('error', event, fields);
  }
}

/**
 * Reads a JSONL log. A torn last line (crash mid-write) is skipped instead of
 * failing the whole read; a malformed line elsewhere is an error.
 */
export function readLog(file: string): LogLine[] {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out: LogLine[] = [];
  lines.forEach((raw, i) => {
    const text = raw.trim();
    if (!text) return;
    try {
      out.push(JSON.parse(text) as LogLine);
    } catch (err) {
      const isLast = lines.slice(i + 1).every((l) => !l.trim());
      if (!isLast) throw new Error(`Malformed log line ${i + 1} in ${file}`, { cause: err });
    }
  });
  return out;
}
