import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { getChunksTable, getTable, resetConnection } from '../src/db/lancedb.js';
import { fromRow, toRow } from '../src/db/schema.js';
import { buildLanceReembedContext, reembedAll, type ReembedContext } from '../src/modules/reembed/index.js';

const mockedEmbed = vi.hoisted(() => vi.fn(async () => new Array(8).fill(0.5)));
vi.mock('../src/modules/embedding/index.js', () => ({ embed: mockedEmbed }));

/** A row mirroring the memory_entries LanceDB schema. */
function entryRow(id: string, content: string): Record<string, unknown> {
  return {
    id,
    tenant_id: 'default',
    title: `title-${id}`,
    content,
    content_type: 'note',
    tags: ['a'],
    source: '',
    status: 'active',
    metadata: '{}',
    vector: [0, 0, 0],
    version: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function chunkRow(parentId: string, index: number, content: string): Record<string, unknown> {
  return {
    id: `${parentId}-c${index}`,
    parent_id: parentId,
    tenant_id: 'default',
    chunk_index: index,
    content,
    vector: [0, 0, 0],
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function makeCtx(overrides: Partial<ReembedContext> = {}): {
  ctx: ReembedContext;
  writeSpy: ReturnType<typeof vi.fn>;
  embedCalls: string[];
} {
  const embedCalls: string[] = [];
  const writeSpy = vi.fn().mockResolvedValue(undefined);
  const ctx: ReembedContext = {
    loadRows: async () => ({
      entries: [entryRow('e1', 'first entry'), entryRow('e2', 'second entry')],
      chunks: [chunkRow('e1', 0, 'first chunk')],
    }),
    embed: async (text) => {
      embedCalls.push(text);
      return [1, 2, 3, 4]; // 4-dim vectors
    },
    writeRows: writeSpy,
    log: () => {},
    ...overrides,
  };
  return { ctx, writeSpy, embedCalls };
}

describe('reembedAll', () => {
  it('re-embeds every entry and chunk, preserving all other fields', async () => {
    const { ctx, writeSpy, embedCalls } = makeCtx();

    const result = await reembedAll(ctx);
    expect(result).toEqual({ entries: 2, chunks: 1, dim: 4 });

    const written = writeSpy.mock.calls[0][0] as { entries: Record<string, unknown>[]; chunks: Record<string, unknown>[] };
    expect(written.entries).toHaveLength(2);
    expect(written.chunks).toHaveLength(1);

    // Vectors replaced with new dim, everything else preserved
    for (const row of written.entries) {
      expect(row.vector).toEqual([1, 2, 3, 4]);
      expect(row.id).toBe(row.id === 'e1' ? 'e1' : 'e2');
      expect(row.content_type).toBe('note');
      expect(row.created_at).toBe('2026-01-01T00:00:00.000Z');
    }
    expect(written.chunks[0].vector).toEqual([1, 2, 3, 4]);
    expect(written.chunks[0].parent_id).toBe('e1');

    // Every unique text was embedded exactly once
    expect(embedCalls).toEqual(['first entry', 'second entry', 'first chunk']);
  });

  it('writes nothing if embedding fails midway (existing table stays intact)', async () => {
    let calls = 0;
    const { ctx, writeSpy } = makeCtx({
      embed: async () => {
        calls++;
        if (calls === 2) throw new Error('embedding api down');
        return [1, 1, 1, 1];
      },
    });

    await expect(reembedAll(ctx)).rejects.toThrow('embedding api down');
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('embeds only chunks with a nonempty approved parent in the same tenant', async () => {
    const { ctx, writeSpy, embedCalls } = makeCtx({
      loadRows: async () => ({
        entries: [
          { ...entryRow('shared', 'approved body'), tenant_id: 'approved-tenant', review_status: 'approved' },
          { ...entryRow('shared', 'pending body'), tenant_id: 'pending-tenant', review_status: 'pending' },
          { ...entryRow('blank', '  '), tenant_id: 'approved-tenant', review_status: 'approved' },
        ],
        chunks: [
          { ...chunkRow('shared', 0, 'approved chunk'), tenant_id: 'approved-tenant' },
          { ...chunkRow('shared', 0, 'pending chunk'), tenant_id: 'pending-tenant' },
          { ...chunkRow('blank', 0, 'stale chunk'), tenant_id: 'approved-tenant' },
          chunkRow('missing', 0, 'orphan chunk'),
        ],
      }),
    });

    expect(await reembedAll(ctx)).toEqual({ entries: 3, chunks: 1, dim: 4 });
    expect(embedCalls).toEqual(['approved body', 'approved chunk']);
    const written = writeSpy.mock.calls[0][0];
    expect(written.entries.slice(1).map((row: Record<string, unknown>) => row.vector)).toEqual([[0, 0, 0, 0], [0, 0, 0, 0]]);
    expect(written.chunks).toEqual([expect.objectContaining({ content: 'approved chunk', tenant_id: 'approved-tenant' })]);
  });

  it('rebuilds an empty dataset so its vector schema follows the active model', async () => {
    const writeSpy = vi.fn().mockResolvedValue(undefined);
    const ctx: ReembedContext = {
      loadRows: async () => ({ entries: [], chunks: [] }),
      embed: async () => [1],
      writeRows: writeSpy,
    };

    const result = await reembedAll(ctx);
    expect(result).toEqual({ entries: 0, chunks: 0, dim: 0 });
    expect(writeSpy).toHaveBeenCalledWith({ entries: [], chunks: [] });
  });

  it('re-embeds all LanceDB rows beyond 10, preserves review_status and parent_id, and skips pending entries', async () => {
    resetConnection();
    mockedEmbed.mockClear();
    const now = '2026-01-01T00:00:00.000Z';
    const parentId = randomUUID();
    const childId = randomUUID();
    const pendingId = randomUUID();
    const entries = [
      {
        id: parentId, tenant_id: 'reembed-t', title: 'Parent', content: 'parent body',
        content_type: 'note' as const, tags: ['t'], source: 'test', status: 'active' as const,
        review_status: 'approved' as const, parent_id: null, metadata: {}, vector: new Array(8).fill(0.1),
        version: 1, created_at: now, updated_at: now,
      },
      {
        id: childId, tenant_id: 'reembed-t', title: 'Child', content: 'child body',
        content_type: 'note' as const, tags: ['t'], source: 'test', status: 'active' as const,
        review_status: 'approved' as const, parent_id: parentId, metadata: {}, vector: new Array(8).fill(0.1),
        version: 1, created_at: now, updated_at: now,
      },
      {
        id: pendingId, tenant_id: 'reembed-t', title: 'Pending', content: 'pending secret body',
        content_type: 'note' as const, tags: ['t'], source: 'agent', status: 'active' as const,
        review_status: 'pending' as const, parent_id: null, metadata: {}, vector: new Array(8).fill(0),
        version: 1, created_at: now, updated_at: now,
      },
      ...Array.from({ length: 9 }, (_, index) => ({
        id: randomUUID(), tenant_id: 'reembed-t', title: `Extra ${index}`, content: `extra body ${index}`,
        content_type: 'note' as const, tags: ['t'], source: 'test', status: 'active' as const,
        review_status: 'approved' as const, parent_id: null, metadata: {}, vector: new Array(8).fill(0.1),
        version: 1, created_at: now, updated_at: now,
      })),
    ];

    const table = await getTable();
    await table.add(entries.map(toRow));
    const chunks = await getChunksTable();
    await chunks.add([{
      id: randomUUID(), parent_id: childId, tenant_id: 'reembed-t', chunk_index: 0,
      content: 'child chunk body', vector: new Array(8).fill(0.1), created_at: now,
    }]);

    const result = await reembedAll(await buildLanceReembedContext());
    expect(result).toEqual({ entries: 12, chunks: 1, dim: 8 });
    expect(mockedEmbed).toHaveBeenCalledTimes(12); // 11 approved entries + 1 chunk
    expect(mockedEmbed).not.toHaveBeenCalledWith('pending secret body');

    const rebuilt = await getTable();
    const fields = (await rebuilt.schema()).fields.map(field => field.name);
    expect(fields).toContain('review_status');
    expect(fields).toContain('parent_id');
    const rows = (await rebuilt.query().limit(20).toArray()).map(fromRow);
    expect(rows).toHaveLength(12);
    expect(rows.find(row => row.id === childId)?.parent_id).toBe(parentId);
    expect(rows.find(row => row.id === pendingId)?.review_status).toBe('pending');
    expect(rows.find(row => row.id === pendingId)?.vector).toEqual(new Array(8).fill(0));
    resetConnection();
  });
});
