import type { FastifyInstance } from 'fastify';
import { requestTenant } from '../../core/tenant-context.js';
import { LanceMemoryRepository } from '../../local/lance-memory-repository.js';
import type { CreateEntryRequest } from '../../types.js';
import { createMemory } from '../memory/create.js';

/**
 * Register the ingest routes.
 */
export async function registerIngestRoutes(app: FastifyInstance) {
  app.post<{ Body: CreateEntryRequest; Querystring: { overwrite?: string } }>('/api/ingest', {
    schema: {
      body: {
        type: 'object',
        required: ['title', 'content', 'content_type'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          content: { type: 'string', minLength: 1, maxLength: 50000 },
          content_type: { type: 'string', enum: ['project', 'note', 'article', 'doc', 'personal_info'] },
          tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20, default: [] },
          source: { type: 'string', maxLength: 500 },
          metadata: { type: 'object', default: {} },
        },
      },
    },
  }, async (request, reply) => {
    const repository = new LanceMemoryRepository(requestTenant(request));
    const body = { ...request.body, source: request.body.source ?? 'mcp:' + new Date().toISOString(), status: 'active' as const };
    return createMemory(repository, body, request.query.overwrite === 'true', reply, entry =>
      reply.status(201).send({ status: true, data: { id: entry.id, title: entry.title } }));
  });
}
