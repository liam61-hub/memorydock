import type { ChunkInfo, MemoryEntry } from '../types.js';
import type { TenantContext } from './tenant-context.js';

export interface MemoryFilter {
  content_type?: string;
  review_status?: 'approved' | 'pending';
  status?: string;
}

export interface VectorHit<T> {
  value: T;
  distance?: number;
}

export interface MemoryRepository {
  readonly context: TenantContext;
  get(id: string): Promise<MemoryEntry | undefined>;
  findByTitle(title: string): Promise<MemoryEntry | undefined>;
  list(filter: MemoryFilter, limit?: number): Promise<MemoryEntry[]>;
  nearest(vector: number[], limit: number): Promise<VectorHit<MemoryEntry>[]>;
  nearestChunks(vector: number[], limit: number): Promise<VectorHit<ChunkInfo>[]>;
  /** The caller serializes changes to an existing entry. Omit chunks to keep its current chunks. */
  save(entry: MemoryEntry, previous?: MemoryEntry, chunks?: ChunkInfo[]): Promise<void>;
  remove(entry: MemoryEntry): Promise<void>;
}
