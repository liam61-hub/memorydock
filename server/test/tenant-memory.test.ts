import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { getChunksTable, getTable } from '../src/db/lancedb.js';
import { toRow } from '../src/db/schema.js';
import { LanceMemoryRepository } from '../src/local/lance-memory-repository.js';
import { registerMemoryRoutes } from '../src/modules/memory/index.js';
import { registerPersonalRoutes } from '../src/modules/personal/index.js';
import { registerProjectRoutes } from '../src/modules/project/index.js';
import { registerSearchRoutes } from '../src/modules/search/index.js';
import { notePath } from '../src/storage/markdown-notes.js';
import type { ChunkInfo, MemoryEntry } from '../src/types.js';

vi.mock('../src/modules/embedding/index.js', () => ({
  checkEmbeddingHealth: async () => true,
  embed: async () => new Array(8).fill(0),
}));

const now = new Date().toISOString();

function memory(tenantId: string, values: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: randomUUID(), tenant_id: tenantId, title: 'Document', content: 'Original content', content_type: 'note',
    tags: ['test'], source: 'test', status: 'active', review_status: 'approved', parent_id: null, metadata: {},
    vector: new Array(8).fill(0), version: 1, created_at: now, updated_at: now, ...values,
  };
}

function chunk(parent: MemoryEntry, content = parent.content): ChunkInfo {
  return {
    id: randomUUID(), parent_id: parent.id, tenant_id: parent.tenant_id, chunk_index: 0,
    content, vector: new Array(8).fill(0), created_at: now,
  };
}

it('prefilters tenants and review status before vector and chunk Top-K', async () => {
  const own = memory('search-b', { vector: new Array(8).fill(0.1) });
  const foreign = Array.from({ length: 5 }, () => memory('search-a'));
  const pending = Array.from({ length: 5 }, () => memory('search-b', { review_status: 'pending' }));
  const table = await getTable();
  await table.add([own, ...foreign, ...pending].map(toRow));
  const chunks = await getChunksTable();
  await chunks.add([
    ...foreign.map(entry => chunk(entry, 'Foreign chunk')),
    ...pending.map(entry => chunk(entry, 'Pending chunk')),
    chunk(memory('search-b'), 'Orphan chunk'),
    chunk(own, 'Approved tenant chunk'),
  ].map(row => ({ ...row })));

  const app = Fastify();
  app.addHook('onRequest', async request => { request.tenantId = 'search-b'; });
  await registerSearchRoutes(app);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/search', payload: { query: 'unmatched', top_k: 1 } });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.items).toEqual([
      expect.objectContaining({
        entry: expect.objectContaining({ id: own.id }),
        matched_chunks: [expect.objectContaining({ content_preview: 'Approved tenant chunk' })],
      }),
    ]);
  } finally {
    await app.close();
  }
});

it('prefilters personal information before applying the limit', async () => {
  const table = await getTable();
  const own = memory('personal-b', { content_type: 'personal_info' });
  const other = Array.from({ length: 201 }, () => memory('personal-a', { content_type: 'personal_info' }));
  await table.add([...other, own].map(toRow));
  const app = Fastify();
  app.addHook('onRequest', async request => { request.tenantId = 'personal-b'; });
  await registerPersonalRoutes(app);
  try {
    expect((await app.inject('/api/personal-info')).json().data.items).toEqual([expect.objectContaining({ id: own.id })]);
  } finally {
    await app.close();
  }
});

it('isolates matching IDs in Markdown and cleans only the current tenant chunks', async () => {
  const a = new LanceMemoryRepository({ tenantId: 'writes-a' });
  const b = new LanceMemoryRepository({ tenantId: 'writes-b' });
  const first = memory('writes-a', { title: "Alice's document" });
  const second = memory('writes-b', { id: first.id, content: 'Tenant B content' });
  await a.save(first, undefined, [chunk(first)]);
  await b.save(second, undefined, [chunk(second)]);
  expect((await a.findByTitle(first.title))?.id).toBe(first.id);
  expect(await readFile(notePath(first.id, 'writes-a'), 'utf8')).toContain(first.content);

  const app = Fastify();
  app.addHook('onRequest', async request => { request.tenantId = 'writes-a'; });
  await registerMemoryRoutes(app);
  try {
    const result = await app.inject({ method: 'POST', url: '/api/memories?overwrite=true', payload: {
      title: first.title, content: 'Replacement', content_type: 'note',
    } });
    expect(result.statusCode).toBe(201);
    expect(await a.get(first.id)).toBeUndefined();
    expect(await readFile(notePath(first.id, 'writes-a'), 'utf8').catch(() => '')).toBe('');
    expect(await readFile(notePath(second.id, 'writes-b'), 'utf8')).toContain(second.content);
    expect(await a.nearestChunks(first.vector, 5)).toHaveLength(0);
    expect(await b.nearestChunks(first.vector, 5)).toHaveLength(1);

    const id = result.json().data.id as string;
    const table = await getChunksTable();
    await table.add([{ ...chunk({ ...first, id }) }]);
    expect((await app.inject({ method: 'DELETE', url: `/api/memories/${id}` })).statusCode).toBe(200);
    expect(await table.countRows("tenant_id = 'writes-a'")).toBe(0);
    expect(await table.countRows("tenant_id = 'writes-b'")).toBe(1);
  } finally {
    await app.close();
  }
});

it('rejects unsafe tenant and note path components', () => {
  expect(() => new LanceMemoryRepository({ tenantId: '../escape' })).toThrow('Invalid tenant ID');
  expect(() => notePath('../escape', 'writes-a')).toThrow('Invalid note ID');
});

it('does not truncate list(), nearestChunks(), or rollback chunks at 10 rows', async () => {
  const repo = new LanceMemoryRepository({ tenantId: 'limit-t' });
  const entries = Array.from({ length: 15 }, (_, index) =>
    memory('limit-t', {
      title: `Limit entry ${index}`,
      vector: new Array(8).fill(index === 14 ? 0.5 : 0),
    }),
  );
  const table = await getTable();
  await table.add(entries.map(toRow));
  const chunks = await getChunksTable();
  const target = entries[14];
  const targetChunk = chunk(target, 'Fifteenth approved entry chunk');
  await chunks.add([{ ...targetChunk }]);

  expect(await repo.list({})).toHaveLength(15);
  const chunkHits = await repo.nearestChunks(new Array(8).fill(0), 1);
  expect(chunkHits).toHaveLength(1);
  expect(chunkHits[0].value.parent_id).toBe(target.id);
  expect(chunkHits[0].value.content).toBe('Fifteenth approved entry chunk');

  const rollbackRepo = new LanceMemoryRepository({ tenantId: 'rollback-t' });
  const existing = memory('rollback-t', { title: 'Rollback entry', content: 'Original body' });
  const originalChunks = Array.from({ length: 12 }, (_, index) => ({
    ...chunk(existing, `Chunk ${index}`),
    chunk_index: index,
  }));
  await rollbackRepo.save(existing, undefined, originalChunks);

  const updated = { ...existing, content: 'Attempted body', version: existing.version + 1 };
  const badChunks = [{ ...chunk(updated, 'Bad chunk'), vector: [1, 2] }];
  await expect(rollbackRepo.save(updated, existing, badChunks)).rejects.toThrow();

  const restoredChunks = await chunks.countRows(`tenant_id = 'rollback-t' AND parent_id = '${existing.id}'`);
  expect(restoredChunks).toBe(12);
  expect((await rollbackRepo.get(existing.id))?.content).toBe('Original body');
});

it('excludes pending proposals from GET /api/projects', async () => {
  const approved = memory('projects-t', { title: 'Approved project', content_type: 'project', review_status: 'approved' });
  const pending = memory('projects-t', { title: 'Pending project', content_type: 'project', review_status: 'pending' });
  const table = await getTable();
  await table.add([approved, pending].map(toRow));

  const app = Fastify();
  app.addHook('onRequest', async request => { request.tenantId = 'projects-t'; });
  await registerProjectRoutes(app);
  try {
    const response = await app.inject('/api/projects');
    expect(response.statusCode).toBe(200);
    const ids = response.json().data.items.map((item: { id: string }) => item.id);
    expect(ids).toContain(approved.id);
    expect(ids).not.toContain(pending.id);
  } finally {
    await app.close();
  }
});

it('returns the last page and includes all approved memories in the tree after 2000 entries', async () => {
  const tenant = 'pagination-t';
  const entries = Array.from({ length: 2001 }, (_, index) => memory(tenant, {
    title: `Page note ${String(index).padStart(4, '0')}`,
    ...(index === 2000 ? {
      content: 'Unique fallback needle token',
      tags: ['fallback-tag'],
      vector: new Array(8).fill(10),
    } : {}),
  }));
  const table = await getTable();
  await table.add([...entries, memory('other-tenant')].map(toRow));

  const app = Fastify();
  app.addHook('onRequest', async request => { request.tenantId = tenant; });
  await registerMemoryRoutes(app);
  await registerProjectRoutes(app);
  await registerSearchRoutes(app);
  try {
    const page = await app.inject('/api/memories?page=21&page_size=100&sort_by=title&sort_order=asc');
    expect(page.statusCode).toBe(200);
    expect(page.json().data).toMatchObject({ total: 2001, items: [{ id: entries[2000].id }] });
    const zeroParams = await app.inject('/api/memories?page=0&page_size=0');
    expect(zeroParams.statusCode).toBe(200);
    expect(zeroParams.json().data).toMatchObject({ page: 1, page_size: 20, total: 2001 });
    const badParams = await app.inject('/api/memories?page=abc&page_size=-5');
    expect(badParams.statusCode).toBe(200);
    expect(badParams.json().data).toMatchObject({ page: 1, page_size: 20, total: 2001 });
    const tree = await app.inject('/api/memories/tree');
    expect(tree.statusCode).toBe(200);
    expect(tree.json().data.items).toHaveLength(2001);
    const projects = await app.inject('/api/projects');
    expect(projects.statusCode).toBe(200);
    expect(projects.json().data.total).toBe(2001);
    const search = await app.inject({
      method: 'POST', url: '/api/search', payload: { query: 'needle', tags: ['fallback-tag'], top_k: 5 },
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().data.items.map((item: { entry: { id: string } }) => item.entry.id)).toContain(entries[2000].id);
  } finally { await app.close(); }
});

it('returns all personal-info entries beyond 200', async () => {
  const tenant = 'personal-limit-t';
  const entries = Array.from({ length: 205 }, (_, index) => memory(tenant, {
    title: `Personal ${index}`, content_type: 'personal_info',
  }));
  const table = await getTable();
  await table.add(entries.map(toRow));

  const app = Fastify();
  app.addHook('onRequest', async request => { request.tenantId = tenant; });
  await registerPersonalRoutes(app);
  try {
    const response = await app.inject('/api/personal-info');
    expect(response.statusCode).toBe(200);
    expect(response.json().data.items).toHaveLength(205);
  } finally { await app.close(); }
});
