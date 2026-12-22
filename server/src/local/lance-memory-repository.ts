import type { Table } from '@lancedb/lancedb';
import type { MemoryFilter, MemoryRepository, VectorHit } from '../core/memory-repository.js';
import { validateTenantId, type TenantContext } from '../core/tenant-context.js';
import { getChunksTable, getTable } from '../db/lancedb.js';
import { fromRow, toRow } from '../db/schema.js';
import { removeMarkdownNote, writeMarkdownNote } from '../storage/markdown-notes.js';
import type { ChunkInfo, MemoryEntry } from '../types.js';

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function chunkFromRow(row: Record<string, unknown>): ChunkInfo {
  return {
    id: row.id as string,
    parent_id: row.parent_id as string,
    tenant_id: row.tenant_id as string,
    chunk_index: Number(row.chunk_index),
    content: row.content as string,
    vector: Array.from(row.vector as Iterable<number>),
    created_at: row.created_at as string,
  };
}

export class LanceMemoryRepository implements MemoryRepository {
  readonly context: TenantContext;
  private readonly scope: string;

  constructor({ tenantId }: TenantContext) {
    validateTenantId(tenantId);
    this.context = { tenantId };
    this.scope = `tenant_id = ${literal(tenantId)}`;
  }

  private byId(id: string) {
    return `${this.scope} AND id = ${literal(id)}`;
  }

  private byParent(id: string) {
    return `${this.scope} AND parent_id = ${literal(id)}`;
  }

  async get(id: string): Promise<MemoryEntry | undefined> {
    const [row] = await (await getTable()).query().where(this.byId(id)).limit(1).toArray();
    return row && fromRow(row);
  }

  async findByTitle(title: string): Promise<MemoryEntry | undefined> {
    const [row] = await (await getTable()).query().where(`${this.scope} AND title = ${literal(title)}`).limit(1).toArray();
    return row && fromRow(row);
  }

  async list(filter: MemoryFilter, limit?: number): Promise<MemoryEntry[]> {
    let predicate = this.scope;
    if (filter.content_type) predicate += ` AND content_type = ${literal(filter.content_type)}`;
    if (filter.review_status) predicate += ` AND review_status = ${literal(filter.review_status)}`;
    if (filter.status) predicate += ` AND status = ${literal(filter.status)}`;
    const table = await getTable();
    // LanceDB defaults query().toArray() to 10 rows when limit is omitted.
    const effectiveLimit = limit ?? await table.countRows(predicate);
    if (effectiveLimit <= 0) return [];
    return (await table.query().where(predicate).limit(effectiveLimit).toArray()).map(fromRow);
  }

  async nearest(vector: number[], limit: number): Promise<VectorHit<MemoryEntry>[]> {
    const rows = await (await getTable()).query().nearestTo(vector)
      .where(`${this.scope} AND review_status = 'approved'`).limit(limit).toArray();
    return rows.map(row => ({ value: fromRow(row), distance: row._distance as number | undefined }));
  }

  async nearestChunks(vector: number[], limit: number): Promise<VectorHit<ChunkInfo>[]> {
    // Older indexes can contain pending or orphan chunks. Filter on the
    // authoritative parent status before LanceDB chooses its nearest hits.
    const chunks = await getChunksTable();
    const chunkCount = await chunks.countRows(this.scope);
    if (chunkCount === 0 || limit <= 0) return [];
    const chunkParentRows = await chunks.query().where(this.scope).select(['parent_id']).limit(chunkCount).toArray();
    const chunkParentIds = [...new Set(chunkParentRows.map(row => row.parent_id as string).filter(Boolean))];
    if (!chunkParentIds.length) return [];

    const table = await getTable();
    const approvedIds: string[] = [];
    for (let offset = 0; offset < chunkParentIds.length; offset += 500) {
      const batch = chunkParentIds.slice(offset, offset + 500);
      const batchIds = batch.map(literal).join(', ');
      const rows = await table.query()
        .where(`${this.scope} AND review_status = 'approved' AND id IN (${batchIds})`)
        .select(['id']).limit(batch.length).toArray();
      approvedIds.push(...rows.map(row => row.id as string));
    }
    if (!approvedIds.length) return [];

    const hits: VectorHit<ChunkInfo>[] = [];
    for (let offset = 0; offset < approvedIds.length; offset += 500) {
      const batchIds = approvedIds.slice(offset, offset + 500).map(literal).join(', ');
      const rows = await chunks.query().nearestTo(vector)
        .where(`${this.scope} AND parent_id IN (${batchIds})`).limit(limit).toArray();
      hits.push(...rows.map(row => ({ value: chunkFromRow(row), distance: row._distance as number | undefined })));
    }
    return hits
      .sort((a, b) => (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY))
      .slice(0, limit);
  }

  private checkTenant(entry: MemoryEntry): void {
    if (entry.tenant_id !== this.context.tenantId) throw new Error('Entry belongs to another tenant');
  }

  async save(entry: MemoryEntry, previous?: MemoryEntry, chunks?: ChunkInfo[]): Promise<void> {
    this.checkTenant(entry);
    if (previous) this.checkTenant(previous);
    if (chunks?.some(chunk => chunk.tenant_id !== entry.tenant_id || chunk.parent_id !== entry.id)) {
      throw new Error('Chunk belongs to another entry');
    }
    const replacing = previous !== undefined && previous.id !== entry.id;
    const chunkTable = chunks !== undefined || replacing ? await getChunksTable() : undefined;
    const table = await getTable();
    const oldChunks = await this.readChunks(chunkTable, previous);

    try {
      await writeMarkdownNote(entry, previous?.id === entry.id && previous.version + 1 === entry.version);
      if (previous && !replacing) await table.delete(this.byId(entry.id));
      await table.add([toRow(entry)]);
      if (previous && chunkTable) await chunkTable.delete(this.byParent(previous.id));
      if (chunks?.length && chunkTable) await chunkTable.add(chunks.map(chunk => ({ ...chunk })));
      if (replacing) {
        await table.delete(this.byId(previous.id));
        await removeMarkdownNote(previous.id, previous.tenant_id);
      }
    } catch (error) {
      await this.rollback(error, table, chunkTable, oldChunks, previous, entry);
    }
  }

  async remove(entry: MemoryEntry): Promise<void> {
    this.checkTenant(entry);
    const table = await getTable();
    const chunks = await getChunksTable();
    const oldChunks = await this.readChunks(chunks, entry);
    try {
      await chunks.delete(this.byParent(entry.id));
      await table.delete(this.byId(entry.id));
      await removeMarkdownNote(entry.id, entry.tenant_id);
    } catch (error) {
      await this.rollback(error, table, chunks, oldChunks, entry);
    }
  }

  private async readChunks(table: Table | undefined, entry: MemoryEntry | undefined): Promise<ChunkInfo[]> {
    if (!table || !entry) return [];
    const predicate = this.byParent(entry.id);
    const count = await table.countRows(predicate);
    if (count === 0) return [];
    return (await table.query().where(predicate).limit(count).toArray()).map(chunkFromRow);
  }

  private async rollback(
    error: unknown, table: Table, chunks: Table | undefined,
    oldChunks: ChunkInfo[], previous?: MemoryEntry, attempted?: MemoryEntry,
  ): Promise<never> {
    try {
      if (attempted && attempted.id !== previous?.id) {
        await table.delete(this.byId(attempted.id));
        await chunks?.delete(this.byParent(attempted.id));
        await removeMarkdownNote(attempted.id, attempted.tenant_id);
      }
      if (previous) {
        await writeMarkdownNote(previous, false);
        await table.delete(this.byId(previous.id));
        await table.add([toRow(previous)]);
        if (chunks) {
          await chunks.delete(this.byParent(previous.id));
          if (oldChunks.length) await chunks.add(oldChunks.map(chunk => ({ ...chunk })));
        }
      }
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], 'Could not restore memory after a storage error', { cause: restoreError });
    }
    throw error;
  }
}
