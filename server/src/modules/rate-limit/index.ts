import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

/**
 * Lightweight in-memory rate limiter middleware (sliding window)
 *
 * Design principles:
 * - Zero external dependencies, backed by an in-memory Map
 * - Rate limit per IP + endpoint
 * - Lazy cleanup: expired records are checked and purged on each request
 * - Memory safe: caps the store at 10000 keys to prevent leaks
 */

interface RateLimitConfig {
  /** Max requests per minute */
  maxPerMinute: number;
}

/** Default rate limit rules */
const DEFAULT_LIMITS: Record<string, RateLimitConfig> = {
  'GET:/api/memories': { maxPerMinute: 60 },
  'GET:/api/search': { maxPerMinute: 60 },
  'POST:/api/search': { maxPerMinute: 60 },
  'POST:/api/memories': { maxPerMinute: 20 },
  'PUT:/api/memories/:id': { maxPerMinute: 20 },
  'DELETE:/api/memories/:id': { maxPerMinute: 20 },
  'POST:/api/ingest': { maxPerMinute: 20 },
  'POST:/api/auth/login': { maxPerMinute: 5 },
  'POST:/api/memories/import': { maxPerMinute: 12 },
  'GET:/api/memories/export': { maxPerMinute: 60 },
  'GET:/api/projects': { maxPerMinute: 30 },
  'GET:/api/personal-info': { maxPerMinute: 30 },
};

/** Default limit (applied when no rule matches) */
const DEFAULT_CONFIG: RateLimitConfig = { maxPerMinute: 30 };

/** Window size (ms) */
const WINDOW_MS = 60_000;

/** In-memory key cap (prevents leaks) */
const MAX_KEYS = 10_000;

function retryAfter(timestamps: number[], now: number): number {
  return Math.max(1, Math.ceil((timestamps[0] + WINDOW_MS - now) / 1000));
}

/** Register a limiter per server, using Fastify's trusted request IP. */
export async function registerRateLimit(app: FastifyInstance) {
  const store = new Map<string, number[]>();
  let lastCleanup = Date.now();

  function allow(key: string, limit: number, now: number): number {
    const recent = store.get(key)?.filter(time => time > now - WINDOW_MS) ?? [];
    if (recent.length >= limit) return retryAfter(recent, now);
    if (!store.has(key) && store.size >= MAX_KEYS) return 60;
    recent.push(now);
    store.set(key, recent);
    return 0;
  }

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.url;
    if (!route?.startsWith('/api/') || route.startsWith('/api/admin/')) return;

    const routeKey = request.method + ':' + route;
    const { maxPerMinute } = DEFAULT_LIMITS[routeKey] ?? DEFAULT_CONFIG;
    const identity = request.cloudIdentity;
    const identityKey = identity ? identity.tenantId + ':' + (identity.kind === 'pat' ? identity.credentialId : identity.userId) : '';
    const now = Date.now();
    if (now - lastCleanup >= WINDOW_MS) {
      for (const [key, timestamps] of store) {
        if (timestamps[timestamps.length - 1] <= now - WINDOW_MS) store.delete(key);
      }
      lastCleanup = now;
    }

    let retry = allow(request.ip + ':' + identityKey + ':' + routeKey, maxPerMinute, now);
    if (!retry && routeKey === 'POST:/api/auth/login') retry = allow(routeKey, 30, now);
    if (!retry) return;

    request.log.warn({ route, retryAfter: retry, tenantId: identity?.tenantId, traceId: request.id }, 'Rate limit exceeded');
    return reply.code(429).header('Retry-After', String(retry)).send({
      status: false, code: 'request.rate_limit', message: 'Rate limit exceeded. Try again in ' + retry + ' seconds.',
    });
  });
}
