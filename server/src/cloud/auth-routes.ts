import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthRepository, CloudIdentity } from '../core/auth-repository.js';
import type { CloudOptions } from './options.js';
import { emailSchema, SESSION_SECONDS, tokenNameSchema } from './sqlite-auth-repository.js';

declare module 'fastify' {
  interface FastifyRequest {
    cloudIdentity?: CloudIdentity;
  }
}

const sessionCookie = '__Host-memorydock_session';
const cookieOptions = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const AUTH_FAIL_WINDOW_MS = 60_000;
const AUTH_FAIL_MAX = 30;
const AUTH_FAIL_MAX_KEYS = 10_000;
const publicReads = new Set(['/api/runtime']);
const patReads = new Set(['/api/auth/me', '/api/memories', '/api/memories/:id', '/api/memories/tree', '/api/memories/export', '/api/projects', '/api/personal-info']);
const patPosts = new Set(['/api/search', '/api/memories', '/api/memories/proposals', '/api/memories/import', '/api/ingest']);
const disabledRoutes = new Set(['/api/projects/import', '/api/projects/scan', '/api/projects/import/:task_id']);

function readMethod(method: string): boolean { return method === 'GET' || method === 'HEAD'; }

function allowsPat(method: string, route: string): boolean {
  if (readMethod(method)) return patReads.has(route);
  if (method === 'POST') return patPosts.has(route);
  return (method === 'PUT' || method === 'DELETE') && route === '/api/memories/:id';
}

function browserOriginMatches(request: FastifyRequest): boolean {
  const { origin, referer } = request.headers;
  const source = origin ?? (referer && URL.canParse(referer) ? new URL(referer).origin : undefined);
  const target = `https://${request.host}`;
  return request.protocol === 'https' && Boolean(source && URL.canParse(target) && source === new URL(target).origin);
}

function cookieValue(request: FastifyRequest): string {
  const cookies = request.headers.cookie?.split(';') ?? [];
  const cookie = cookies.map(value => value.trim()).find(value => value.startsWith(`${sessionCookie}=`));
  return cookie?.slice(sessionCookie.length + 1) ?? '';
}

function error(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ status: false, code, message });
}

export function registerCloudAuth(app: FastifyInstance, auth: AuthRepository, options: CloudOptions, version: string): void {
  const authFailures = new Map<string, number[]>();
  let lastAuthCleanup = Date.now();

  function cleanupAuthFailures(now: number): void {
    if (now - lastAuthCleanup < AUTH_FAIL_WINDOW_MS) return;
    for (const [ip, timestamps] of authFailures) {
      if (timestamps[timestamps.length - 1] <= now - AUTH_FAIL_WINDOW_MS) authFailures.delete(ip);
    }
    lastAuthCleanup = now;
  }

  function failureRetryAfter(ip: string, now: number): number {
    const recent = authFailures.get(ip)?.filter(time => time > now - AUTH_FAIL_WINDOW_MS) ?? [];
    if (recent.length) authFailures.set(ip, recent);
    else authFailures.delete(ip);
    if (recent.length < AUTH_FAIL_MAX) return 0;
    return Math.max(1, Math.ceil((recent[0] + AUTH_FAIL_WINDOW_MS - now) / 1000));
  }

  function recordAuthFailure(ip: string, now: number): void {
    const recent = authFailures.get(ip)?.filter(time => time > now - AUTH_FAIL_WINDOW_MS) ?? [];
    if (!authFailures.has(ip) && authFailures.size >= AUTH_FAIL_MAX_KEYS) return;
    recent.push(now);
    authFailures.set(ip, recent);
  }

  app.addHook('onClose', async () => { auth.close(); });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    const route = request.routeOptions.url ?? '';
    const pathname = request.url.split('?', 1)[0];
    if (!route.startsWith('/api/') && !pathname.startsWith('/api/') && pathname !== '/api') return;

    reply.header('Cache-Control', 'no-store');
    const { method, headers } = request;
    const allowedCors = options.corsOrigin && headers.origin === options.corsOrigin;
    if (options.corsOrigin) reply.header('Vary', 'Origin');
    if (allowedCors) reply.header('Access-Control-Allow-Origin', options.corsOrigin);
    if (method === 'OPTIONS' && headers['access-control-request-method']) {
      if (!allowedCors) return error(reply, 403, 'auth.cors', 'Origin is not allowed');
      return reply.code(204).header('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE')
        .header('Access-Control-Allow-Headers', 'Authorization, Content-Type').send();
    }

    if (readMethod(method) && publicReads.has(route)) return;
    if (method === 'POST' && route === '/api/auth/login') {
      if (!browserOriginMatches(request)) return error(reply, 403, 'auth.origin', 'A same-origin HTTPS request is required');
      return;
    }

    const authorization = headers.authorization;
    const identity = authorization === undefined ? auth.authenticateSession(cookieValue(request))
      : auth.authenticateToken(authorization.match(/^Bearer (\S+)$/i)?.[1] ?? '');
    if (!identity) {
      const now = Date.now();
      cleanupAuthFailures(now);
      const retry = failureRetryAfter(request.ip, now);
      if (retry) {
        return error(reply.header('Retry-After', String(retry)), 429, 'request.rate_limit', `Rate limit exceeded. Try again in ${retry} seconds.`);
      }
      recordAuthFailure(request.ip, now);
      return error(reply.header('WWW-Authenticate', 'Bearer realm="MemoryDock"'), 401, 'auth.required', 'Sign in or provide a valid API token');
    }
    if (pathname.startsWith('/api/admin/') || disabledRoutes.has(route)) {
      return error(reply, 403, 'cloud.disabled', 'This endpoint is unavailable in Cloud Personal Mode');
    }
    if (identity.kind === 'pat' && !allowsPat(method, route)) {
      return error(reply, 403, 'auth.scope', 'This action requires a console session');
    }
    if (identity.kind === 'session' && !readMethod(method) && !browserOriginMatches(request)) {
      return error(reply, 403, 'auth.origin', 'A same-origin HTTPS request is required');
    }
    request.cloudIdentity = identity;
    request.tenantId = identity.tenantId;
  });

  app.options('/api/*', async (_request, reply) => reply.code(204).send());
  app.get('/api/runtime', async () => ({ mode: 'cloud', auth_required: true, version }));

  app.post('/api/auth/login', { bodyLimit: 4096 }, async (request, reply) => {
    const parsed = z.object({ email: emailSchema, password: z.string().min(1).max(256) }).safeParse(request.body);
    if (!parsed.success) return error(reply, 400, 'request.invalid', 'A valid email and password are required');
    const identity = await auth.login(parsed.data.email, parsed.data.password);
    if (!identity) {
      request.log.warn({ route: '/api/auth/login', traceId: request.id }, 'Cloud login failed');
      return error(reply, 401, 'auth.credentials', 'Email or password is incorrect');
    }
    const oldSession = auth.authenticateSession(cookieValue(request));
    if (oldSession) auth.revokeSession(oldSession);
    const session = auth.createSession(identity);
    request.log.info({ userId: identity.userId, tenantId: identity.tenantId, traceId: request.id }, 'Cloud session started');
    return reply.header('Set-Cookie', `${sessionCookie}=${session}; ${cookieOptions}; Max-Age=${SESSION_SECONDS}`)
      .send({ status: true, data: identity });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    auth.revokeSession(request.cloudIdentity!);
    return reply.header('Set-Cookie', `${sessionCookie}=; ${cookieOptions}; Max-Age=0`).send({ status: true });
  });

  app.get('/api/auth/me', async request => {
    const { tenantId, userId, email, workspace } = request.cloudIdentity!;
    return { status: true, data: { tenantId, userId, email, workspace } };
  });

  app.get('/api/tokens', async request => ({ status: true, data: auth.listTokens(request.cloudIdentity!) }));

  app.post('/api/tokens', { bodyLimit: 4096 }, async (request, reply) => {
    const schema = z.object({ name: tokenNameSchema, expiresAt: z.iso.datetime({ offset: true }).nullable().optional() });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) return error(reply, 400, 'request.invalid', 'Provide a token name and an optional expiration date');
    const expiresAt = parsed.data.expiresAt ? Date.parse(parsed.data.expiresAt) : null;
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now())) {
      return error(reply, 400, 'request.invalid', 'Token expiration must be in the future');
    }
    const identity = request.cloudIdentity!;
    const token = auth.createToken(identity, parsed.data.name, expiresAt);
    request.log.info({ userId: identity.userId, tenantId: identity.tenantId, tokenId: token.id, traceId: request.id }, 'Cloud API token created');
    return reply.code(201).send({ status: true, data: token });
  });

  app.delete<{ Params: { id: string } }>('/api/tokens/:id', async (request, reply) => {
    const identity = request.cloudIdentity!;
    if (!auth.revokeToken(identity, request.params.id)) return error(reply, 404, 'auth.token_not_found', 'Token not found');
    request.log.info({ userId: identity.userId, tenantId: identity.tenantId, tokenId: request.params.id, traceId: request.id }, 'Cloud API token revoked');
    return reply.send({ status: true });
  });
}
