/**
 * The quiet retry in api.real.ts. A crashed server copy stays in the proxy's list
 * for about 1.5 s; whether the app's catch-up lands in that window is luck. These
 * tests make it happen on demand with a fake fetch, and count the calls.
 *
 * Run: bun test (in snap/)
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';

// The real session storage needs a phone (SecureStore). The retry never touches it.
mock.module('@/lib/auth-storage', () => ({
  loadSession: async () => null,
  saveSession: async () => {},
  clearSession: async () => {},
}));

let api: typeof import('./api.real');
beforeAll(async () => {
  api = await import('./api.real');
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Step = number | 'network' | { status: number; retryAfter: string };

/** A fake fetch that answers with `steps` in order (the last one repeats). Returns the call log. */
function fakeFetch(steps: Step[], body: unknown = {}): { calls: number } {
  const log = { calls: 0 };
  globalThis.fetch = (async () => {
    const step = steps[Math.min(log.calls, steps.length - 1)];
    log.calls++;
    if (step === 'network') throw new TypeError('Network request failed');
    const status = typeof step === 'number' ? step : step.status;
    const headers = typeof step === 'number' ? undefined : { 'retry-after': step.retryAfter };
    return new Response(status === 200 ? JSON.stringify(body) : '', { status, headers });
  }) as unknown as typeof fetch;
  return log;
}

test('a read survives a crashed copy: 502, 502, then 200', async () => {
  const log = fakeFetch([502, 502, 200], { friends: [] });
  expect(await api.getFriends()).toEqual([]);
  expect(log.calls).toBe(3);
});

test('a read survives a network error (no connection, DNS, TLS)', async () => {
  const log = fakeFetch(['network', 200], { conversations: [] });
  expect(await api.getConversations()).toEqual([]);
  expect(log.calls).toBe(2);
});

test('gives up after 3 retries, within 1.5 s, and the error reaches the screen', async () => {
  const log = fakeFetch([503]);
  const started = Date.now();
  await expect(api.getInbox()).rejects.toMatchObject({ code: 503 });
  const waited = Date.now() - started;
  expect(log.calls).toBe(4);
  // 200 + 400 + 600 ms, plus 0-100 ms of jitter each.
  expect(waited).toBeGreaterThanOrEqual(1200);
  expect(waited).toBeLessThan(1600);
});

test('a 500 is a server bug: no retry, so it stays visible', async () => {
  const log = fakeFetch([500, 200], { messages: [] });
  await expect(api.getMessages('anna')).rejects.toMatchObject({ code: 500 });
  expect(log.calls).toBe(1);
});

test('getSnap is never repeated: opening a snap marks it viewed', async () => {
  const log = fakeFetch([502, 200]);
  await expect(api.getSnap('1')).rejects.toMatchObject({ code: 502 });
  expect(log.calls).toBe(1);
});

test('writes are never repeated: a message must not be sent twice', async () => {
  const log = fakeFetch([502, 200]);
  await expect(api.sendMessage('anna', 'hi')).rejects.toMatchObject({ code: 502 });
  expect(log.calls).toBe(1);
});

test('429 is retried only when Retry-After fits in the wait budget', async () => {
  const soon = fakeFetch([{ status: 429, retryAfter: '0' }, 200], { friends: [] });
  expect(await api.getFriends()).toEqual([]);
  expect(soon.calls).toBe(2);

  const later = fakeFetch([{ status: 429, retryAfter: '60' }, 200], { friends: [] });
  await expect(api.getFriends()).rejects.toMatchObject({ code: 429 });
  expect(later.calls).toBe(1);
});
