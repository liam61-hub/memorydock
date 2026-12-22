import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from 'fastify';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { cloudOptions } from './cloud/options.js';
import { isLoopback, runtimeMode } from './core/runtime.js';
import { registerMemoryRoutes } from './modules/memory/index.js';
import { registerSearchRoutes } from './modules/search/index.js';
import { registerIngestRoutes } from './modules/ingest/index.js';
import { registerPersonalRoutes } from './modules/personal/index.js';
import { registerProjectRoutes } from './modules/project/index.js';
import { registerRateLimit } from './modules/rate-limit/index.js';
import { registerBackupRoutes, startScheduledBackup } from './modules/backup/index.js';
import { checkEmbeddingHealth } from './modules/embedding/index.js';
import { getTable } from './db/lancedb.js';

/** True when this module is the process entry point (node dist/index.js). */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return true; // e.g. node -e
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function packageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || 'unknown';
  } catch { return 'unknown'; }
}

export async function buildServer(): Promise<FastifyInstance> {
  const cloud = runtimeMode() === 'cloud' ? cloudOptions() : undefined;
  if (!cloud && !isLoopback(config.host)) throw new Error('Local Mode requires a loopback HOST');
  const version = packageVersion();
  // ---- Structured logging ----
  const app = Fastify({
    trustProxy: cloud?.trustProxy ?? false,
    logController: cloud ? new Fastify.LogController({ disableRequestLogging: true }) : undefined,
    logger: {
      level: process.env.LOG_LEVEL || 'info',
      formatters: {
        level(label) {
          return { level: label };
        },
      },
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
    },
  });

  // ---- Global error handling ----
  app.setErrorHandler((error: FastifyError, request, reply) => {
    // Fastify request body schema validation error
    if (error.validation) {
      return reply.status(400).send({
        status: false,
        message: `Validation error: ${error.message}`,
      });
    }

    if (cloud) {
      const status = error.statusCode ?? 500;
      if (status >= 500) {
        request.log.error({ type: error.name, stack: error.stack?.split('\n').slice(1).filter(line => /^\s+at\s/.test(line)), traceId: request.id }, 'Cloud request failed');
      }
      return reply.status(status).send({
        status: false, code: status >= 500 ? 'server.error' : 'request.invalid',
        message: status >= 500 ? 'Internal server error' : 'Invalid request',
      });
    }
    request.log.error(error);
    return reply.status(error.statusCode || 500).send({
      status: false,
      message: error.message || 'Internal server error',
    });
  });

  if (cloud) {
    const { SqliteAuthRepository } = await import('./cloud/sqlite-auth-repository.js');
    const { registerCloudAuth } = await import('./cloud/auth-routes.js');
    const auth = new SqliteAuthRepository(cloud.dbPath, cloud.sessionSecret);
    try {
      if (!auth.owner()) {
        if (!cloud.initEmail || !cloud.initPassword) {
          throw new Error('Initialize the cloud workspace with memorydock cloud init or CLOUD_INIT_EMAIL and CLOUD_INIT_PASSWORD');
        }
        await auth.bootstrap(cloud.initEmail, cloud.initPassword);
      }
    } catch (error) {
      auth.close();
      throw error;
    }
    registerCloudAuth(app, auth, cloud, version);
    app.setNotFoundHandler((request, reply) => reply.code(404).send({ status: false, code: 'request.not_found', message: 'Route not found', path: request.routeOptions.url }));
    app.addHook('preSerialization', async (_request, reply, payload: unknown) => {
      if (reply.statusCode >= 400 && payload && typeof payload === 'object' && 'status' in payload && payload.status === false && !('code' in payload)) {
        return { ...payload, code: reply.statusCode === 404 ? 'request.not_found' : `request.${reply.statusCode}` };
      }
    });
  } else {
    app.get('/api/runtime', async () => ({ mode: 'local', auth_required: false, version }));
  }

  // The React console is built into dist/admin. Keep it same-origin with the
  // loopback API so no browser token or CORS configuration is required.
  const adminRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'admin');
  const sendAdminFile = async (relative: string, reply: FastifyReply) => {
    const file = path.resolve(adminRoot, relative || 'index.html');
    if (!file.startsWith(`${path.resolve(adminRoot)}${path.sep}`) && file !== path.join(path.resolve(adminRoot), 'index.html')) throw new Error('Invalid admin asset path');
    const content = await fs.promises.readFile(file);
    if (file.endsWith('.html')) reply.type('text/html; charset=utf-8');
    else if (file.endsWith('.js')) reply.type('text/javascript; charset=utf-8');
    else if (file.endsWith('.css')) reply.type('text/css; charset=utf-8');
    return reply.send(content);
  };
  // The console is the first-class local entry point. Keep `/app` as a
  // backwards-compatible redirect for links created by earlier releases.
  app.get('/', async (_request, reply) => sendAdminFile('index.html', reply));
  app.get<{ Params: { '*': string } }>('/assets/*', async (request, reply) => sendAdminFile(`assets/${request.params['*']}`, reply));
  app.get('/app', async (_request, reply) => reply.redirect('/', 308));
  app.get('/app/', async (_request, reply) => reply.redirect('/', 308));
  app.get<{ Params: { '*': string } }>('/app/assets/*', async (request, reply) => reply.redirect(`/assets/${request.params['*']}`, 308));

  // ---- Health checks ----
  // Full health check
  app.get('/health', async () => {
    if (cloud) return { status: 'ok', version };
    const embeddingStarted = Date.now();
    const embeddingOk = await checkEmbeddingHealth();
    const embeddingLatency = Date.now() - embeddingStarted;

    let dbEntryCount = 0;
    let dbConnected: boolean;
    try {
      const table = await getTable();
      await table.query().limit(1).toArray();
      dbConnected = true;
      // Attempt to gather entry stats (may be slow; only computed on demand)
      try {
        dbEntryCount = await table.countRows();
      } catch {
        // Stats failure must not affect the health check
      }
    } catch {
      dbConnected = false;
    }

    const mem = process.memoryUsage();
    return {
      status: dbConnected ? 'ok' : 'degraded',
      version,
      uptime: Math.round(process.uptime()),
      db: dbConnected ? 'connected' : 'disconnected',
      db_entry_count: dbEntryCount,
      embedding_api: embeddingOk ? 'ok' : 'degraded',
      embedding_latency_ms: embeddingLatency,
      memory_mb: {
        heap_used: Math.round(mem.heapUsed / 1024 / 1024),
        rss: Math.round(mem.rss / 1024 / 1024),
      },
    };
  });

  // Readiness check (all dependencies ready)
  app.get('/health/readiness', async (_request, reply) => {
    if (cloud) {
      try {
        await getTable();
      } catch {
        return reply.code(503).send({ status: 'not ready', db: false });
      }
      return { status: 'ready', db: true };
    }
    const embeddingOk = await checkEmbeddingHealth();
    try {
      await getTable();
    } catch {
      return { status: 'not ready', embedding_api: embeddingOk, db: false };
    }
    return { status: 'ready', embedding_api: embeddingOk, db: true };
  });

  // Liveness check (minimal: only confirms the process is alive)
  app.get('/health/liveness', async () => {
    return { status: 'alive' };
  });

  // Register modules
  await registerRateLimit(app);
  await registerMemoryRoutes(app);
  await registerSearchRoutes(app);
  await registerIngestRoutes(app);
  await registerPersonalRoutes(app);
  await registerProjectRoutes(app);
  if (cloud) {
    const { registerMemoryTransfer } = await import('./cloud/memory-transfer.js');
    registerMemoryTransfer(app);
  } else {
    await registerBackupRoutes(app);
  }
  return app;
}

/** Run startup checks and begin listening. Called by the CLI and direct entry point. */
export async function startServer(): Promise<FastifyInstance> {
  const app = await buildServer();
  if (runtimeMode() === 'local') startScheduledBackup(app);
  async function shutdown(signal: string) {
    app.log.info(`Received ${signal}, shutting down gracefully...`);
    try {
      await app.close();
      app.log.info('Server closed');
      process.exit(0);
    } catch (err) {
      app.log.error('Error during shutdown: %s', (err as Error).message);
      process.exit(1);
    }
  }

  const sigterm = () => void shutdown('SIGTERM');
  const sigint = () => void shutdown('SIGINT');
  process.on('SIGTERM', sigterm);
  process.on('SIGINT', sigint);
  app.addHook('onClose', async () => {
    process.off('SIGTERM', sigterm);
    process.off('SIGINT', sigint);
  });

  // ---- Startup checks ----
  const skipChecks = process.env.SKIP_STARTUP_CHECKS === 'true';

  if (!skipChecks) {
    let checkErrors = 0;

    // 1. Required configuration checks
    if (!config.embedding.baseUrl) {
      app.log.warn('EMBEDDING_BASE_URL is not configured — embedding and search will fail until it is set');
    } else if (!config.embedding.apiKey) {
      app.log.info('EMBEDDING_API_KEY is not set; the endpoint must permit unauthenticated requests');
    }
    if (!config.llm.apiKey) {
      app.log.warn('LLM_API_KEY is not set — project import summaries will fall back to README snippets');
    }

    // 2. LanceDB directory is writable
    const lancedbPath = config.lancedb.path;
    try {
      if (!fs.existsSync(lancedbPath)) {
        fs.mkdirSync(lancedbPath, { recursive: true });
      }
      fs.accessSync(lancedbPath, fs.constants.W_OK);
      app.log.info({ path: lancedbPath }, 'LanceDB storage OK');
    } catch {
      app.log.error({ path: lancedbPath }, 'LanceDB path not writable');
      checkErrors++;
    }

    // 3. Embedding API connectivity.
    //    Unconfigured = warn and start in degraded mode; configured but
    //    unreachable = hard fail (fail-fast on misconfiguration).
    if (!config.embedding.baseUrl) {
      app.log.warn('Embedding not configured — skipping connectivity check');
    } else {
      try {
        const ok = await checkEmbeddingHealth();
        if (ok) {
          app.log.info('Embedding API reachable');
        } else {
          app.log.warn('Embedding API health check failed');
        }
      } catch (err) {
        app.log.error({ err: (err as Error).message }, 'Embedding API unreachable');
        checkErrors++;
      }
    }

    // 4. LanceDB tables are readable/writable
    try {
      const table = await getTable();
      await table.query().limit(1).toArray();
      app.log.info('LanceDB table readable');
    } catch (err) {
      app.log.error({ err: (err as Error).message }, 'LanceDB table not readable');
      checkErrors++;
    }

    if (checkErrors > 0) {
      app.log.error({ errors: checkErrors }, 'Startup checks failed, exiting');
      process.exit(1);
    }
  } else {
    app.log.warn('Skipping startup checks (SKIP_STARTUP_CHECKS=true)');
  }

  // Start
  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info({ host: config.host, port: config.port }, 'Server started');
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  return app;
}

// Auto-start when run directly (node dist/index.js or npx tsx src/index.ts).
if (isMainModule()) {
  startServer().catch(err => {
    console.error('Server failed to start:', err);
    process.exit(1);
  });
}
