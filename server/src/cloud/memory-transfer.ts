import type { FastifyInstance } from 'fastify';
import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { config } from '../config.js';
import { IMPORT_BATCH_SIZE, noteIdSchema, transferNoteSchema, type ExportPage, type TransferNote } from '../core/markdown-transfer.js';
import { requestTenant } from '../core/tenant-context.js';
import { LanceMemoryRepository } from '../local/lance-memory-repository.js';
import { embedMemory } from '../modules/memory/embedding.js';
import { notePath, tenantNotesRoot } from '../storage/markdown-notes.js';
import type { MemoryEntry } from '../types.js';
import { withEntryLock } from '../utils/entry-lock.js';

const batch = z.strictObject({
  notes: z.array(transferNoteSchema).min(1).max(IMPORT_BATCH_SIZE),
  onConflict: z.enum(['skip', 'overwrite']).default('skip'),
});

function transferFields(existing: MemoryEntry): TransferNote {
  const { id, title, content, content_type, tags, source, status, review_status, parent_id, metadata, version, created_at, updated_at } = existing;
  return { id, title, content, content_type, tags, source, status, review_status, parent_id, metadata, version, created_at, updated_at };
}

export function registerMemoryTransfer(app: FastifyInstance): void {
  app.post('/api/memories/import', { bodyLimit: 16 * 1024 * 1024 }, async (request, reply) => {
    const parsed = batch.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ status: false, code: 'import.invalid', message: 'Invalid Markdown note batch' });
    const repository = new LanceMemoryRepository(requestTenant(request));
    const { tenantId } = repository.context;
    const result = { imported: 0, overwritten: 0, skipped: 0 };
    for (const note of parsed.data.notes) {
      const outcome = await withEntryLock(`entry:${tenantId}:${note.id}`, async () => {
        const current = await repository.get(note.id);
        const indexedNote = note.tags.length ? note : { ...note, tags: ['uncategorized'] };
        if (current && (parsed.data.onConflict === 'skip' || isDeepStrictEqual(transferFields(current), indexedNote))) return 'skipped';
        if (note.parent_id) {
          const visited = new Set([note.id]);
          let cursor: string | null = note.parent_id;
          while (cursor) {
            if (visited.has(cursor)) return 'invalid-parent';
            visited.add(cursor);
            const parent: MemoryEntry | undefined = await repository.get(cursor);
            if (!parent) return 'invalid-parent';
            cursor = parent.parent_id;
          }
        }
        let embedded: Awaited<ReturnType<typeof embedMemory>>;
        try {
          embedded = note.review_status === 'pending' || !note.content.trim()
            ? { vector: new Array(config.embedding.dim).fill(0), chunks: [] }
            : await embedMemory(note.content, note.id, tenantId, note.created_at);
        } catch {
          return 'embedding-failed';
        }
        await repository.save({ ...note, tenant_id: tenantId, vector: embedded.vector }, current, embedded.chunks);
        return current ? 'overwritten' : 'imported';
      });
      if (outcome === 'invalid-parent') {
        return reply.code(400).send({ status: false, code: 'import.parent', message: 'Missing or cyclic parent in import batch', data: result });
      }
      if (outcome === 'embedding-failed') {
        return reply.code(503).send({ status: false, code: 'embedding.unavailable', message: 'Embedding service unavailable, please try later', data: result });
      }
      result[outcome]++;
    }
    request.log.info({ tenantId, ...result, traceId: request.id }, 'Cloud Markdown import completed');
    return reply.send({ status: true, data: result });
  });

  app.get<{ Querystring: { after?: string } }>('/api/memories/export', async (request, reply) => {
    const { after } = request.query;
    if (after !== undefined && !noteIdSchema.safeParse(after).success) {
      return reply.code(400).send({ status: false, code: 'export.invalid', message: 'Invalid export cursor' });
    }
    const { tenantId } = requestTenant(request);
    let files: Dirent[];
    try {
      files = await readdir(tenantNotesRoot(tenantId), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      files = [];
    }
    const ids = files.filter(file => file.isFile() && file.name.endsWith('.md'))
      .map(file => file.name.slice(0, -3)).filter(id => noteIdSchema.safeParse(id).success && (!after || id > after)).sort();
    const data: ExportPage = { notes: [], next: ids.length > IMPORT_BATCH_SIZE ? ids[IMPORT_BATCH_SIZE - 1] : null };
    for (const id of ids.slice(0, IMPORT_BATCH_SIZE)) {
      try {
        data.notes.push({ id, markdown: await readFile(notePath(id, tenantId), 'utf8') });
      } catch (error) {
        // A note may be deleted between listing and reading it.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return reply.send({ status: true, data });
  });
}
