import { v4 as uuidv4 } from 'uuid';
import type { ChunkInfo } from '../../types.js';
import { chunkContent, needsChunking } from '../chunking/index.js';
import { embed } from '../embedding/index.js';

export async function embedMemory(content: string, id: string, tenantId: string, createdAt: string) {
  if (!needsChunking(content)) return { vector: await embed(content), chunks: [] };

  const chunks: ChunkInfo[] = [];
  for (const text of chunkContent(content)) {
    chunks.push({
      id: uuidv4(), parent_id: id, tenant_id: tenantId, chunk_index: chunks.length,
      content: text, vector: await embed(text), created_at: createdAt,
    });
  }
  const vector = chunks[0].vector.map((_, index) =>
    chunks.reduce((sum, chunk) => sum + chunk.vector[index] / chunks.length, 0));
  return { vector, chunks };
}
