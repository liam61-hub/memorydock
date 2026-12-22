import * as lancedb from '@lancedb/lancedb';
import { isDeepStrictEqual } from 'node:util';
import { config } from '../config.js';
import type { Connection, Table } from '@lancedb/lancedb';
import { withEntryLock } from '../utils/entry-lock.js';

let conn: Connection | null = null;
let table: Table | null = null;
let chunksTable: Table | null = null;
let indexed = false;

export const TABLE_NAME = 'memory_entries';
export const CHUNKS_TABLE_NAME = 'memory_chunks';
/** Pre-2.0 table names, supported only by the one-time legacy copier. */
export const LEGACY_TABLE_NAME = 'knowledge_entries';
export const LEGACY_CHUNKS_TABLE_NAME = 'knowledge_chunks';

function comparableRow(row: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
    value && typeof value === 'object' && Symbol.iterator in value ? Array.from(value as Iterable<unknown>) : value,
  ]));
}

async function migrateLegacyTable(db: Connection, legacyName: string, currentName: string): Promise<void> {
  const names = await db.tableNames();
  if (!names.includes(legacyName)) return;

  const legacy = await db.openTable(legacyName);
  try {
    const legacyCount = await legacy.countRows();
    const rows = legacyCount > 0 ? await legacy.query().limit(legacyCount).toArrow() : undefined;
    if (rows && rows.numRows !== legacyCount) throw new Error('Legacy table changed during migration');

    const existing = names.includes(currentName);
    const current = existing ? await db.openTable(currentName)
      : rows ? await db.createTable(currentName, rows) : await db.createEmptyTable(currentName, await legacy.schema());
    try {
      if (existing && rows) {
        // Older builds could leave a truncated copy. Append only when every
        // existing row matches the corresponding row in the source.
        const copiedCount = await current.countRows();
        if (copiedCount > 0) {
          const copied = await current.query().limit(copiedCount).toArray();
          const sourcePrefix = rows.slice(0, copiedCount).toArray();
          if (!isDeepStrictEqual(copied.map(comparableRow), sourcePrefix.map(comparableRow))) {
            throw new Error('Memory table migration verification failed: destination differs from the legacy copy');
          }
        }
        if (copiedCount < legacyCount) await current.add(rows.slice(copiedCount));
      }
      const currentCount = await current.countRows();
      if (rows && currentCount !== legacyCount) {
        throw new Error(`Memory table migration verification failed: ${legacyCount} source rows, ${currentCount} destination rows`);
      }
    } finally {
      current.close();
    }
  } finally {
    legacy.close();
  }
  await db.dropTable(legacyName);
}

export async function migrateLegacyTables(db: Connection): Promise<void> {
  await migrateLegacyTable(db, LEGACY_TABLE_NAME, TABLE_NAME);
  await migrateLegacyTable(db, LEGACY_CHUNKS_TABLE_NAME, CHUNKS_TABLE_NAME);
}

export async function getConnection(): Promise<Connection> {
  if (conn) return conn;
  return withEntryLock('lancedb:connection', async () => {
    if (conn) return conn;
    const opened = await lancedb.connect(config.lancedb.path);
    try {
      await migrateLegacyTables(opened);
    } catch (error) {
      opened.close();
      throw error;
    }
    conn = opened;
    return opened;
  });
}

/**
 * Bring an existing table up to the current schema: add the columns that were
 * introduced after 2.0 (`version`, `review_status`, `parent_id`) when they are
 * missing. Re-reads the schema before each addition so consecutive adds in one
 * call always work from fresh state. Shared by `getTable()` and the storage
 * migration, so a migrated index is schema-identical to a freshly created one.
 */
export async function ensureCurrentSchema(table: Table): Promise<void> {
  const ensureColumn = async (name: string, valueSql: string): Promise<void> => {
    const schema = await table.schema();
    if (schema.fields.some((f: { name: string }) => f.name === name)) return;
    await table.addColumns([{ name, valueSql }]);
  };
  // Existing rows default to version 1 and approved review status; parent_id
  // must be string-typed so it can hold the '' values toRow() writes.
  await ensureColumn('version', '1');
  await ensureColumn('review_status', "'approved'");
  await ensureColumn('parent_id', "''");
}

export async function getTable(): Promise<Table> {
  if (table) return table;
  return withEntryLock('lancedb:entries', async () => {
    table ??= await openEntries();
    return table;
  });
}

async function openEntries(): Promise<Table> {
  const db = await getConnection();
  const tableNames = await db.tableNames();

  let opened: Table;
  if (tableNames.includes(TABLE_NAME)) {
    opened = await db.openTable(TABLE_NAME);
    indexed = true; // assume already indexed if table exists
    await ensureCurrentSchema(opened);
  } else {
    // Create the table with one empty seed row so LanceDB infers the schema
    const seed = {
      id: '__seed__',
      tenant_id: 'default',
      title: '',
      content: '',
      content_type: 'note',
      tags: ['__seed__'],
      source: '',
      status: 'active',
      review_status: 'approved',
      parent_id: '',
      metadata: '{}',
      vector: new Array(Number(process.env.EMBEDDING_DIM || config.embedding.dim)).fill(0),
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    opened = await db.createTable(TABLE_NAME, [seed]);
    // Delete the seed row
    await opened.delete("id = '__seed__'");
  }

  return opened;
}

/**
 * Ensure the vector index has been created.
 */
export async function ensureIndex(): Promise<void> {
  if (indexed) return;
  const t = await getTable();
  try {
    await t.createIndex('vector', {
      config: lancedb.Index.ivfPq({ numPartitions: 4, numSubVectors: 8 }),
    });
    indexed = true;
  } catch (err) {
    // Index may already exist
    console.warn('ensureIndex: index may already exist, skipping:', (err as Error).message);
    indexed = true;
  }
}

export async function getChunksTable(): Promise<Table> {
  if (chunksTable) return chunksTable;
  return withEntryLock('lancedb:chunks', async () => {
    chunksTable ??= await openChunks();
    return chunksTable;
  });
}

async function openChunks(): Promise<Table> {
  const db = await getConnection();
  const tableNames = await db.tableNames();

  let opened: Table;
  if (tableNames.includes(CHUNKS_TABLE_NAME)) {
    opened = await db.openTable(CHUNKS_TABLE_NAME);
  } else {
    const seed = {
      id: '__seed__',
      parent_id: '__seed__',
      tenant_id: 'default',
      chunk_index: 0,
      content: '',
      vector: new Array(Number(process.env.EMBEDDING_DIM || config.embedding.dim)).fill(0),
      created_at: new Date().toISOString(),
    };
    opened = await db.createTable(CHUNKS_TABLE_NAME, [seed]);
    await opened.delete("id = '__seed__'");
  }

  return opened;
}

export function resetConnection(): void {
  conn = null;
  table = null;
  chunksTable = null;
  indexed = false;
}
