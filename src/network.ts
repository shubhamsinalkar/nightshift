/** What git, gh, Node and Tirion say when the internet or a service cannot be reached. */
const NETWORK_ERRORS: readonly RegExp[] = [
  /could not resolve (host|proxy)/i,
  /failed to connect to|couldn't connect to server/i,
  /connection (was )?(reset|refused|timed out)/i,
  /(recv|send) failure/i,
  /error connecting to|dial tcp/i,
  /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH/,
  /gave up after \d+ reconnect attempts/i,
];

/** Whether an error text means a lost connection, which is never the batch's fault. */
export const isNetworkError = (text: string): boolean => NETWORK_ERRORS.some((pattern) => pattern.test(text));
