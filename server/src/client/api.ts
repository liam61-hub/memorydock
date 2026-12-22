import type { ClientProfile } from './profile.js';

export class MemoryDockApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number, options?: ErrorOptions) {
    super(message, options);
  }
}

export async function apiRequest<T>(profile: ClientProfile, endpoint: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && init.body !== null) headers.set('Content-Type', 'application/json');
  if (profile.mode === 'cloud') headers.set('Authorization', `Bearer ${profile.token}`);
  let response: Response;
  try {
    response = await fetch(`${profile.url}${endpoint}`, {
      ...init, headers, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new MemoryDockApiError(`Could not reach MemoryDock at ${profile.url}. Check the connection and server URL.`, 0, undefined, { cause: error });
  }

  const body = await response.json().catch(() => undefined) as { status?: boolean; data?: T; message?: string } | undefined;
  if (response.status === 401) throw new MemoryDockApiError('MemoryDock rejected the credentials (401). Check whether the API token expired or was revoked.', 401);
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('Retry-After')) || 60;
    throw new MemoryDockApiError(`MemoryDock rate limit reached (429). Retry in ${retryAfter} seconds.`, 429, retryAfter * 1000);
  }
  if (!response.ok || !body?.status) {
    const summary = typeof body?.message === 'string' ? body.message : '';
    const message = profile.mode === 'local' ? summary || `MemoryDock API error ${response.status}`
      : `MemoryDock API error ${response.status}${summary ? `: ${summary.replaceAll(profile.token, '[redacted]').slice(0, 300)}` : ''}`;
    throw new MemoryDockApiError(message, response.status);
  }
  return body.data as T;
}
