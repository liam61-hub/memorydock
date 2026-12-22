import type { FastifyInstance } from 'fastify';
import { requestTenant } from '../../core/tenant-context.js';
import { withoutVector } from '../../db/schema.js';
import { LanceMemoryRepository } from '../../local/lance-memory-repository.js';

/**
 * Register the personal-info query route.
 */
export async function registerPersonalRoutes(app: FastifyInstance) {

  app.get('/api/personal-info', async (request, reply) => {
    const query = request.query as { tags?: string };
    const repository = new LanceMemoryRepository(requestTenant(request));
    let rows = await repository.list({ content_type: 'personal_info', review_status: 'approved' });

    // Filter by tags
    if (query.tags) {
      const filterTags = query.tags.split(',');
      rows = rows.filter(r => filterTags.some(t => r.tags.includes(t)));
    }

    // Sort by sort_order
    rows.sort((a, b) => {
      const orderA = (a.metadata as Record<string, number>)?.sort_order ?? 99;
      const orderB = (b.metadata as Record<string, number>)?.sort_order ?? 99;
      return orderA - orderB;
    });

    return reply.send({
      status: true,
      data: { items: rows.map(withoutVector) },
    });
  });
}
