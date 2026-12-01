/**
 * Real HTTP client. Same exports as `api.mock.ts`.
 *
 * On a 401 from a protected call this refreshes once and replays; a 401 that
 * still comes back means the refresh failed too, and `useApi` logs the user out.
 */
import { loadSession, saveSession } from '@/lib/auth-storage';
import {
  ApiError,
  type AddFriendResponse,
  type ApiConversation,
  type ApiFriend,
  type ApiFriendRequest,
  type ApiMessage,
  type ApiSnap,
  type ApiSnapSummary,
  type AuthResponse,
  type SendSnapInput,
  type Tokens,
} from '@/lib/api.types';
import { API_BASE_URL } from '@/lib/config';

let accessToken: string | null = null;
let refreshToken: string | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
  if (token === null) refreshToken = null;
}

export function setTokens(tokens: Tokens | null): void {
  if (!tokens) {
    accessToken = null;
    refreshToken = null;
    return;
  }
  accessToken = tokens.access_token;
  refreshToken = tokens.refresh_token;
}

/** For the realtime socket, which authenticates with the same access token. */
export function getAccessToken(): string | null {
  return accessToken;
}

/**
 * Trade the refresh token for a new pair. For callers outside this file — the
 * socket, whose handshake is refused once its access token has expired.
 */
export function refreshSession(): Promise<boolean> {
  return tryRefresh();
}

export async function register(username: string, password: string): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/register', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
}

export async function login(username: string, password: string): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  });
}

export async function getFriends(): Promise<ApiFriend[]> {
  const body = await requestJson<{ friends: ApiFriend[] }>('/friends', { method: 'GET' }, { auth: true, retryTransient: true });
  return body.friends;
}

export async function getFriendRequests(): Promise<ApiFriendRequest[]> {
  const body = await requestJson<{ requests: ApiFriendRequest[] }>(
    '/friends/requests',
    { method: 'GET' },
    { auth: true, retryTransient: true },
  );
  return body.requests;
}

export async function addFriend(friendUsername: string): Promise<AddFriendResponse> {
  return requestJson<AddFriendResponse>(
    '/friends',
    {
      method: 'POST',
      body: JSON.stringify({ friend_username: friendUsername }),
    },
    { auth: true },
  );
}

export async function deleteFriend(username: string): Promise<void> {
  await request('/friends/' + encodeURIComponent(username), { method: 'DELETE' }, { auth: true });
}

export async function sendSnap(input: SendSnapInput): Promise<void> {
  const form = new FormData();
  form.append(
    'file',
    {
      uri: input.photo.uri,
      name: input.photo.mimetype === 'image/png' ? 'snap.png' : 'snap.jpg',
      type: input.photo.mimetype,
    } as unknown as Blob,
  );
  form.append('recipients', JSON.stringify(input.recipients));
  if (input.text) form.append('text', input.text);

  await request('/snaps', { method: 'POST', body: form }, { auth: true, jsonBody: false });
}

export async function getConversations(): Promise<ApiConversation[]> {
  const body = await requestJson<{ conversations: ApiConversation[] }>(
    '/conversations',
    { method: 'GET' },
    { auth: true, retryTransient: true },
  );
  return body.conversations;
}

/** Newest first, 50 at a time. Pass the oldest id you have as `before` for the page before it. */
export async function getMessages(username: string, before?: string): Promise<ApiMessage[]> {
  const query = before ? `?before=${encodeURIComponent(before)}` : '';
  const body = await requestJson<{ messages: ApiMessage[] }>(
    `/messages/${encodeURIComponent(username)}${query}`,
    { method: 'GET' },
    { auth: true, retryTransient: true },
  );
  return body.messages;
}

export async function sendMessage(username: string, text: string): Promise<ApiMessage> {
  return requestJson<ApiMessage>(
    `/messages/${encodeURIComponent(username)}`,
    { method: 'POST', body: JSON.stringify({ body: text }) },
    { auth: true },
  );
}

export async function getInbox(): Promise<ApiSnapSummary[]> {
  const body = await requestJson<{ snaps: ApiSnapSummary[] }>('/snaps', { method: 'GET' }, { auth: true, retryTransient: true });
  return body.snaps;
}

/** One-shot: this call is what marks the snap viewed. */
export async function getSnap(id: string): Promise<ApiSnap> {
  return requestJson<ApiSnap>(`/snaps/${encodeURIComponent(id)}`, { method: 'GET' }, { auth: true });
}

export async function reportScreenshot(id: string): Promise<void> {
  await request(`/snaps/${encodeURIComponent(id)}/screenshot`, { method: 'POST' }, { auth: true });
}

type RequestOptions = {
  auth?: boolean;
  jsonBody?: boolean;
  /** Refresh the token once and replay on a 401. */
  retry?: boolean;
  /**
   * Quietly try again when the server is briefly unreachable. Only for reads that
   * are safe to repeat. `getSnap` is a GET but marks the snap viewed, so it must
   * not set this, and neither may any write.
   */
  retryTransient?: boolean;
};

/**
 * Waits before each quiet retry: three tries, under 1.5 s in total. Long enough
 * to cover a crashed server copy (about 1.5 s until the proxy stops sending
 * traffic to it), short enough that a real outage still shows its error soon.
 */
const RETRY_DELAYS_MS = [200, 400, 600];
/**
 * After a reconnect, every screen fetches at the same moment, on every phone.
 * A random extra wait spreads their retries out instead of all landing together.
 */
const RETRY_JITTER_MS = 100;
/** 502, 503, 504: the request never reached a working server copy, or the server said "later". */
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/**
 * How long to wait before retry number `attempt` (1, 2, …), or null to give up.
 * `outcome` is the HTTP status, or 'network' when fetch itself failed (no
 * connection, DNS, TLS). A 500 is a bug in the server, and repeating it only hides it.
 */
function retryDelayMs(outcome: number | 'network', attempt: number, retryAfterMs: number | null): number | null {
  if (attempt > RETRY_DELAYS_MS.length) return null;
  if (outcome === 429) {
    // The server says when to come back. Wait that long only if it fits our budget.
    return retryAfterMs !== null && retryAfterMs <= RETRY_DELAYS_MS[attempt - 1] + RETRY_JITTER_MS
      ? retryAfterMs
      : null;
  }
  if (outcome !== 'network' && !TRANSIENT_STATUSES.has(outcome)) return null;
  return RETRY_DELAYS_MS[attempt - 1] + Math.random() * RETRY_JITTER_MS;
}

/** Retry-After in milliseconds: either seconds or an HTTP date. Null if missing or unreadable. */
function retryAfterMs(res: Response): number | null {
  const value = res.headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** fetch, with the quiet retries when `retryTransient` asks for them. */
async function fetchWithRetry(url: string, init: RequestInit, retryTransient: boolean): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, init);
    } catch (error) {
      const delay = retryTransient ? retryDelayMs('network', attempt, null) : null;
      if (delay === null) throw error;
      await wait(delay);
      continue;
    }
    const delay = retryTransient && !res.ok ? retryDelayMs(res.status, attempt, retryAfterMs(res)) : null;
    if (delay === null) return res;
    await wait(delay);
  }
}

async function requestJson<T>(path: string, init: RequestInit, options: RequestOptions = {}): Promise<T> {
  const res = await request(path, init, { jsonBody: true, ...options });
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function request(path: string, init: RequestInit, options: RequestOptions = {}): Promise<Response> {
  const { auth = false, jsonBody = true, retry = true, retryTransient = false } = options;

  const headers = new Headers(init.headers);
  if (jsonBody && init.body) headers.set('Content-Type', 'application/json');
  if (auth && accessToken) headers.set('Authorization', `Bearer ${accessToken}`);

  const res = await fetchWithRetry(`${API_BASE_URL}${path}`, { ...init, headers }, retryTransient);

  if (res.status === 401 && auth && retry && refreshToken) {
    const refreshed = await tryRefresh();
    if (refreshed) return request(path, init, { ...options, retry: false });
  }

  if (!res.ok) await throwApiError(res);
  return res;
}

/**
 * Several calls can 401 at once when the access token expires (the chats screen
 * alone makes four in parallel, and the socket may be reconnecting too). They
 * all share one refresh instead of each starting their own.
 */
let refreshInFlight: Promise<boolean> | null = null;

function tryRefresh(): Promise<boolean> {
  refreshInFlight ??= doRefresh().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function doRefresh(): Promise<boolean> {
  const usedToken = refreshToken;
  if (!usedToken) return false;

  try {
    const res = await fetch(`${API_BASE_URL}/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: usedToken }),
    });

    if (!res.ok) return false;

    const body: unknown = await res.json();
    const tokens = (body as { tokens?: Tokens }).tokens;
    if (!tokens?.access_token || !tokens.refresh_token) return false;

    // Signed out while this was in flight. Writing the new tokens now would
    // quietly sign them back in.
    if (refreshToken !== usedToken) return false;

    setTokens(tokens);

    const session = await loadSession();
    if (session) await saveSession({ ...session, tokens });

    return true;
  } catch {
    return false;
  }
}

async function throwApiError(res: Response): Promise<never> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ApiError(res.status, 'Något gick fel');
  }

  if (
    body &&
    typeof body === 'object' &&
    'code' in body &&
    'message' in body &&
    typeof (body as { code: unknown }).code === 'number' &&
    typeof (body as { message: unknown }).message === 'string'
  ) {
    throw new ApiError((body as { code: number }).code, (body as { message: string }).message);
  }

  throw new ApiError(res.status, 'Något gick fel');
}
