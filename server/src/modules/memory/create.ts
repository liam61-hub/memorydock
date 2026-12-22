import type { FastifyReply } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import type { MemoryRepository } from '../../core/memory-repository.js';
import type { CreateEntryRequest, MemoryEntry } from '../../types.js';
import { withEntryLock } from '../../utils/entry-lock.js';
import { embedMemory } from './embedding.js';

export async function createMemory(
  repository: MemoryRepository, body: CreateEntryRequest, overwrite: boolean,
  reply: FastifyReply, respond: (entry: MemoryEntry) => FastifyReply,
) {
  const { title, content, content_type, tags = [], source = '', status = 'active', metadata = {}, parent_id = null } = body;
  if (!title.trim() || !content.trim()) {
    return reply.status(400).send({ status: false, message: 'title and content cannot be blank' });
  }
  const { tenantId } = repository.context;
  return withEntryLock(`create:${tenantId}:${title}`, async () => {
    const existing = await repository.findByTitle(title);
    if (existing && !overwrite) {
      return reply.status(409).send({
        status: false,
        message: `An entry with title "${title.slice(0, 50)}" already exists. Use ?overwrite=true to replace it.`,
        existing_id: existing.id,
      });
    }

    const id = uuidv4();
    const now = new Date().toISOString();
    let embedded: Awaited<ReturnType<typeof embedMemory>>;
    try {
      embedded = await embedMemory(content, id, tenantId, now);
    } catch {
      return reply.status(503).send({ status: false, message: 'Embedding service unavailable, please try later' });
    }
    const entry: MemoryEntry = {
      id, tenant_id: tenantId, title, content, content_type, tags, source, status, metadata, parent_id,
      review_status: 'approved', vector: embedded.vector, version: 1, created_at: now, updated_at: now,
    };
    const chunks = embedded.chunks.length ? embedded.chunks : undefined;
    if (existing) {
      await withEntryLock(`entry:${tenantId}:${existing.id}`, async () => {
        const current = await repository.get(existing.id);
        await repository.save(entry, current?.title === title ? current : undefined, chunks);
      });
    } else {
      await repository.save(entry, undefined, chunks);
    }
    return respond(entry);
  });
}
