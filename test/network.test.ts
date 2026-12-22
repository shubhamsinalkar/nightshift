import { describe, expect, it } from 'vitest';
import { isNetworkError } from '../src/network.ts';

describe('isNetworkError', () => {
  it.each([
    "git push -u origin fix/a failed (128): fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com",
    "git ls-remote failed (128): fatal: unable to access 'https://github.com/x/y.git/': Failed to connect to github.com port 443",
    'fatal: unable to access: Recv failure: Connection was reset',
    'gh pr create failed (1): error connecting to api.github.com',
    'gh pr list failed (1): Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host',
    'TypeError: fetch failed',
    "Workflow failed at fix: exit 1 failure: provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 24s; try again",
  ])('reads "%s" as a lost connection', (message) => {
    expect(isNetworkError(message)).toBe(true);
  });

  it.each([
    "git push failed (128): fatal: unable to access 'https://github.com/x/y.git/': The requested URL returned error: 403",
    'git push failed (1): ! [rejected] fix/a -> fix/a (non-fast-forward)',
    'gh pr create failed (1): a pull request for branch "fix/a" already exists',
    'permission denied',
  ])('leaves "%s" an ordinary error', (message) => {
    expect(isNetworkError(message)).toBe(false);
  });
});
