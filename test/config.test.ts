import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { paths, readEnv, runDateFolder } from '../src/config.ts';

describe('readEnv', () => {
  it('reads the known keys and trims whitespace', () => {
    expect(
      readEnv({ GROQ_API_KEY: ' gsk_1 ', GEMINI_API_KEY: 'g2', SONAR_TOKEN: 's3\n' }),
    ).toEqual({ GROQ_API_KEY: 'gsk_1', GEMINI_API_KEY: 'g2', SONAR_TOKEN: 's3' });
  });

  it('treats missing, empty and whitespace-only values as unset', () => {
    expect(readEnv({ GROQ_API_KEY: '', GEMINI_API_KEY: '   ' })).toEqual({
      GROQ_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      SONAR_TOKEN: undefined,
    });
  });

  it('ignores unrelated variables', () => {
    expect(readEnv({ PATH: 'x', OTHER_KEY: 'y' })).toEqual({
      GROQ_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      SONAR_TOKEN: undefined,
    });
  });

  it('defaults to process.env', () => {
    const saved = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'from-process';
    try {
      expect(readEnv().GROQ_API_KEY).toBe('from-process');
    } finally {
      if (saved === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = saved;
    }
  });
});

describe('runDateFolder', () => {
  it('names the folder runs/<YYYY-MM-DD> with zero padding', () => {
    expect(runDateFolder(new Date(2026, 0, 5, 12))).toBe(path.join(paths.runs, '2026-01-05'));
    expect(runDateFolder(new Date(2026, 11, 20, 12))).toBe(path.join(paths.runs, '2026-12-20'));
  });

  it('uses the local date, so a shift that starts before midnight keeps that date', () => {
    expect(runDateFolder(new Date(2026, 11, 20, 23, 59, 59))).toBe(path.join(paths.runs, '2026-12-20'));
    expect(runDateFolder(new Date(2026, 11, 21, 0, 0, 0))).toBe(path.join(paths.runs, '2026-12-21'));
  });

  it('lives under the repository runs/ folder', () => {
    expect(path.dirname(runDateFolder(new Date(2026, 11, 20)))).toBe(paths.runs);
  });
});
