export const sessionExpired = 'memorydock:session-expired';

export interface WorkspaceIdentity {
  tenantId: string;
  email: string;
  workspace: string;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  const body = await response.json().catch(() => null) as { status?: boolean; data?: T; message?: string } | null;
  if (response.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/me') {
    window.dispatchEvent(new Event(sessionExpired));
  }
  if (!response.ok || !body?.status) throw new ApiError(body?.message || `Request failed (${response.status})`, response.status);
  return body.data as T;
}

export async function loadConsoleSession(signal: AbortSignal): Promise<WorkspaceIdentity | null | 'login'> {
  const response = await fetch('/api/runtime', { credentials: 'same-origin', signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new ApiError(`Could not load runtime (${response.status})`, response.status);
  const runtime = await response.json() as { mode?: string };
  if (runtime.mode === 'local') return null;
  if (runtime.mode !== 'cloud') throw new Error('Unrecognized MemoryDock runtime');
  try {
    return await request<WorkspaceIdentity>('/api/auth/me', { signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return 'login';
    throw error;
  }
}
