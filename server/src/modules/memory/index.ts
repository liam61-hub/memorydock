import type { FastifyInstance } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { requestTenant } from '../../core/tenant-context.js';
import { withoutVector } from '../../db/schema.js';
import { LanceMemoryRepository } from '../../local/lance-memory-repository.js';
import { withEntryLock } from '../../utils/entry-lock.js';
import { createMemory } from './create.js';
import { embedMemory } from './embedding.js';
import { config } from '../../config.js';
import type { CreateEntryRequest, UpdateEntryRequest } from '../../types.js';

/** Valid content_type enum values */
const VALID_CONTENT_TYPES = new Set(['project', 'note', 'article', 'doc', 'personal_info']);

/** Valid status enum values */
const VALID_STATUSES = new Set(['active', 'archived']);

/** Valid list sort fields */
const SORT_FIELDS = ['created_at', 'updated_at', 'title'] as const;
type SortField = (typeof SORT_FIELDS)[number];

/** UUID format validation (prevents where() injection) */
const UUID_RE = /^[0-9a-f-]{36}$/;
function isValidUUID(id: string): boolean {
  return UUID_RE.test(id);
}

const proposalBodySchema = z.object({
  title: z.string().min(1).max(500).refine(value => value.trim().length > 0),
  content: z.string().min(1).max(50000).refine(value => value.trim().length > 0),
  content_type: z.enum(['project', 'note', 'article', 'doc', 'personal_info']),
  tags: z.array(z.string().max(50)).max(20).default([]),
  source: z.string().max(500).default('agent'),
  metadata: z.record(z.string(), z.unknown()).default({}),
  parent_id: z.string().regex(UUID_RE).nullable().default(null),
});

/**
 * Register the memory CRUD routes.
 */
export async function registerMemoryRoutes(app: FastifyInstance) {

  // Agent-initiated memories are deliberately kept out of search until a
  // person reviews them in the local console.
  app.post('/api/memories/proposals', async (request, reply) => {
    const parsed = proposalBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ status: false, message: 'Invalid proposal payload' });
    }
    const { title, content, content_type, tags, source, metadata, parent_id } = parsed.data;
    const repository = new LanceMemoryRepository(requestTenant(request));
    const now = new Date().toISOString();
    const entry = {
      id: uuidv4(), tenant_id: repository.context.tenantId, title, content, content_type, tags, source,
      status: 'active' as const, review_status: 'pending' as const, parent_id,
      // Pending entries need a schema-compatible placeholder vector until a
      // person approves them and the real embedding is generated.
      metadata, vector: new Array(config.embedding.dim).fill(0), version: 1, created_at: now, updated_at: now,
    };
    await repository.save(entry);
    return reply.status(201).send({ status: true, data: withoutVector(entry) });
  });

  app.post<{ Params: { id: string } }>('/api/memories/:id/approve', async (request, reply) => {
    const id = request.params.id;
    if (!isValidUUID(id)) return reply.status(400).send({ status: false, message: 'Invalid id format' });
    const repository = new LanceMemoryRepository(requestTenant(request));
    return withEntryLock('entry:' + repository.context.tenantId + ':' + id, async () => {
      const current = await repository.get(id);
      if (!current) return reply.status(404).send({ status: false, message: 'Entry not found' });
      if (current.review_status === 'approved') return reply.send({ status: true, data: withoutVector(current) });

      const now = new Date().toISOString();
      let embedded: Awaited<ReturnType<typeof embedMemory>>;
      try {
        embedded = !current.content.trim()
          ? { vector: new Array(config.embedding.dim).fill(0), chunks: [] }
          : await embedMemory(current.content, id, current.tenant_id, now);
      } catch {
        return reply.status(503).send({ status: false, message: 'Embedding service unavailable, please try later' });
      }
      const approved = { ...current, vector: embedded.vector, review_status: 'approved' as const, version: current.version + 1, updated_at: now };
      await repository.save(approved, current, embedded.chunks);
      return reply.send({ status: true, data: withoutVector(approved) });
    });
  });

  // Create entry
  app.post<{ Body: CreateEntryRequest; Querystring: { overwrite?: string } }>('/api/memories', {
    schema: {
      body: {
        type: 'object',
        required: ['title', 'content', 'content_type'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          content: { type: 'string', minLength: 1, maxLength: 50000 },
          content_type: { type: 'string', enum: ['project', 'note', 'article', 'doc', 'personal_info'] },
          tags: { type: 'array', items: { type: 'string', maxLength: 50 }, maxItems: 20, default: [] },
          source: { type: 'string', maxLength: 500, default: '' },
          status: { type: 'string', enum: ['active', 'archived'], default: 'active' },
          metadata: { type: 'object', default: {} },
        },
      },
    },
  }, async (request, reply) => {
    const repository = new LanceMemoryRepository(requestTenant(request));
    return createMemory(repository, request.body, request.query.overwrite === 'true', reply,
      entry => reply.status(201).send({ status: true, data: withoutVector(entry) }));
  });

  // Get single entry
  app.get<{ Params: { id: string } }>('/api/memories/:id', async (request, reply) => {
    const rowId = request.params.id;
    if (!isValidUUID(rowId)) {
      return reply.status(400).send({ status: false, message: 'Invalid id format' });
    }

    const repository = new LanceMemoryRepository(requestTenant(request));
    const entry = await repository.get(rowId);
    if (!entry) return reply.status(404).send({ status: false, message: 'Entry not found' });
    return reply.send({ status: true, data: withoutVector(entry) });
  });

  // Update entry
  app.put<{ Params: { id: string }; Body: UpdateEntryRequest }>('/api/memories/:id', async (request, reply) => {
    const rowId = request.params.id;
    if (!isValidUUID(rowId)) {
      return reply.status(400).send({ status: false, message: 'Invalid id format' });
    }

    const repository = new LanceMemoryRepository(requestTenant(request));
    const { title, content, content_type, tags, status, metadata, parent_id, append_content, version } = request.body;

    // Semantic validation (fast-fail outside the lock)
    if (content_type !== undefined && !VALID_CONTENT_TYPES.has(content_type)) {
      return reply.status(400).send({
        status: false,
        message: `Invalid content_type: ${content_type}. Must be one of: ${[...VALID_CONTENT_TYPES].join(', ')}`,
      });
    }
    if (content !== undefined && append_content !== undefined) {
      return reply.status(400).send({
        status: false,
        message: 'content and append_content are mutually exclusive',
      });
    }
    if (content !== undefined && (!Number.isInteger(version) || (version as number) < 1)) {
      return reply.status(400).send({
        status: false,
        message: 'content replace requires version — fetch the entry first (GET /api/memories/:id) or use append_content for incremental updates',
      });
    }

    // Serialize per entry ID: wrap the whole read-modify-reembed-delete-write cycle in a critical section
    return withEntryLock('entry:' + repository.context.tenantId + ':' + rowId, async () => {
      const existing = await repository.get(rowId);
      if (!existing) return reply.status(404).send({ status: false, message: 'Entry not found' });

      if (parent_id !== undefined) {
        if (parent_id === rowId) return reply.status(400).send({ status: false, message: 'A note cannot be its own parent' });
        let cursor = parent_id;
        const visited = new Set([rowId]);
        while (cursor) {
          if (visited.has(cursor)) return reply.status(400).send({ status: false, message: 'Moving this note would create a cycle' });
          visited.add(cursor);
          const parent = await repository.get(cursor);
          if (!parent) return reply.status(400).send({ status: false, message: 'Parent note not found' });
          cursor = parent.parent_id;
        }
      }

      // Full replace: optimistic-lock check prevents overwriting from a stale snapshot
      if (content !== undefined && version !== existing.version) {
        return reply.status(409).send({
          status: false,
          message: 'Entry was updated by someone else (version mismatch). Re-read the entry and retry.',
          current_version: existing.version,
        });
      }

      const newContent = content !== undefined
        ? content
        : (append_content !== undefined ? existing.content + append_content : existing.content);
      const contentChanged = newContent !== existing.content;

      const now = new Date().toISOString();
      let embedded: Awaited<ReturnType<typeof embedMemory>> | undefined;
      if (contentChanged && existing.review_status === 'approved') {
        try {
          embedded = !newContent.trim()
            ? { vector: new Array(config.embedding.dim).fill(0), chunks: [] }
            : await embedMemory(newContent, rowId, existing.tenant_id, now);
        } catch {
          return reply.status(503).send({ status: false, message: 'Embedding service unavailable, please try later' });
        }
      }

      const updated = {
        ...existing,
        title: title ?? existing.title,
        content: newContent,
        content_type: content_type ?? existing.content_type,
        tags: tags ?? existing.tags,
        status: status ?? existing.status,
        metadata: metadata ?? existing.metadata,
        // `null` explicitly moves an entry back to the top level; nullish
        // coalescing would silently keep the old parent instead.
        parent_id: parent_id !== undefined ? parent_id : existing.parent_id,
        vector: embedded?.vector ?? existing.vector,
        version: existing.version + 1,
        updated_at: now,
      };

      await repository.save(updated, existing, embedded?.chunks);

      return reply.send({ status: true, data: withoutVector(updated) });
    });
  });

  // Delete entry
  app.delete<{ Params: { id: string } }>('/api/memories/:id', async (request, reply) => {
    const rowId = request.params.id;
    if (!isValidUUID(rowId)) {
      return reply.status(400).send({ status: false, message: 'Invalid id format' });
    }

    const repository = new LanceMemoryRepository(requestTenant(request));
    return withEntryLock('entry:' + repository.context.tenantId + ':' + rowId, async () => {
      const existing = await repository.get(rowId);
      if (!existing && repository.context.tenantId !== 'default') {
        return reply.status(404).send({ status: false, message: 'Entry not found' });
      }
      if (existing) await repository.remove(existing);
      return reply.send({ status: true, message: 'Deleted' });
    });
  });

  // List entries
  app.get('/api/memories', async (request, reply) => {
    const query = request.query as {
      content_type?: string;
      tags?: string;
      status?: string;
      review_status?: string;
      sort_by?: string;
      sort_order?: string;
      page?: string;
      page_size?: string;
    };

    const parsedPage = parseInt(query.page || '1', 10);
    const page = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
    const parsedPageSize = parseInt(query.page_size || '20', 10);
    const pageSize = Math.min(Number.isInteger(parsedPageSize) && parsedPageSize >= 1 ? parsedPageSize : 20, 100);
    const repository = new LanceMemoryRepository(requestTenant(request));
    let rows = await repository.list({
      content_type: query.content_type && VALID_CONTENT_TYPES.has(query.content_type) ? query.content_type : undefined,
      status: query.status && VALID_STATUSES.has(query.status) ? query.status : undefined,
      review_status: query.review_status === 'pending' ? 'pending' : 'approved',
    });

    // Tag filter (LanceDB array-column filtering is limited; handled in memory)
    if (query.tags) {
      const filterTags = query.tags.split(',');
      rows = rows.filter(r => filterTags.some(t => r.tags.includes(t)));
    }

    const sortBy: SortField = (SORT_FIELDS as readonly string[]).includes(query.sort_by || '')
      ? (query.sort_by as SortField)
      : 'created_at';
    const descending = query.sort_order !== 'asc';
    rows.sort((a, b) => {
      const compared = a[sortBy].localeCompare(b[sortBy]);
      return (descending ? -1 : 1) * compared || a.id.localeCompare(b.id);
    });

    // Pagination
    const total = rows.length;
    const offset = (page - 1) * pageSize;
    const paged = rows.slice(offset, offset + pageSize);

    return reply.send({
      status: true,
      data: {
        items: paged.map(withoutVector),
        page,
        page_size: pageSize,
        total,
      },
    });
  });

  app.get('/api/memories/tree', async (request, reply) => {
    const repository = new LanceMemoryRepository(requestTenant(request));
    const rows = await repository.list({ review_status: 'approved' });
    const ids = new Set(rows.map(entry => entry.id));
    const byParent = new Map<string | null, typeof rows>();
    for (const entry of rows) {
      const key = entry.parent_id && ids.has(entry.parent_id) ? entry.parent_id : null;
      const children = byParent.get(key);
      if (children) children.push(entry);
      else byParent.set(key, [entry]);
    }
    const visit = (parentId: string | null): unknown[] => (byParent.get(parentId) || [])
      .sort((a, b) => a.title.localeCompare(b.title))
      .map(entry => ({ ...withoutVector(entry), children: visit(entry.id) }));
    return reply.send({ status: true, data: { items: visit(null) } });
  });
}
