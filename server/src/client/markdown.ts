import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { IMPORT_BATCH_SIZE, noteIdSchema, parseMarkdownNote, type ExportPage, type ImportSummary, type TransferNote } from '../core/markdown-transfer.js';
import { apiRequest, MemoryDockApiError } from './api.js';
import type { ClientProfile } from './profile.js';

/** Resolve parents first and break one link in each cycle. */
export function orderNotes(notes: TransferNote[], warn: (message: string) => void): TransferNote[] {
  const byId = new Map(notes.map(note => [note.id, note]));
  if (byId.size !== notes.length) throw new Error('The Markdown directory contains duplicate note IDs');
  const completed = new Set<string>();
  const ordered: TransferNote[] = [];
  for (const note of notes) {
    const path: TransferNote[] = [];
    const visiting = new Set<string>();
    let current: TransferNote | undefined = note;
    while (current && !completed.has(current.id)) {
      visiting.add(current.id);
      const parent: TransferNote | undefined = current.parent_id ? byId.get(current.parent_id) : undefined;
      if (current.parent_id && (!parent || visiting.has(parent.id))) {
        warn(`Note ${current.id}: ${parent ? 'cyclic' : 'missing'} parent. Importing this note at the top level.`);
        path.push({ ...current, parent_id: null });
        break;
      }
      path.push(current);
      current = parent;
    }
    for (const item of path.reverse()) {
      ordered.push(item);
      completed.add(item.id);
    }
  }
  return ordered;
}

export async function readImportNotes(dir: string, warn: (message: string) => void): Promise<TransferNote[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const notes: TransferNote[] = [];
  for (const file of entries.filter(file => file.isFile() && file.name.endsWith('.md')).sort((a, b) => a.name.localeCompare(b.name))) {
    const markdown = await fs.readFile(path.join(dir, file.name), 'utf8');
    try {
      notes.push(parseMarkdownNote(markdown));
    } catch (error) {
      throw new Error(`Invalid MemoryDock Markdown note: ${file.name}`, { cause: error });
    }
  }
  return orderNotes(notes, warn);
}

async function retryTransfer<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof MemoryDockApiError) || attempt >= 5 || (error.status > 0 && error.status < 500 && error.status !== 429)) throw error;
      await setTimeout(Math.max(500 * 2 ** attempt, Math.min(error.retryAfterMs ?? 0, 60_000)));
    }
  }
}

export async function importNotes(
  profile: ClientProfile & { mode: 'cloud' }, notes: TransferNote[], onConflict: 'skip' | 'overwrite',
  progress: (message: string) => void,
): Promise<ImportSummary> {
  const summary = { imported: 0, overwritten: 0, skipped: 0 };
  let offset = 0;
  while (offset < notes.length) {
    const batch: TransferNote[] = [];
    let bytes = 0;
    for (const note of notes.slice(offset, offset + IMPORT_BATCH_SIZE)) {
      const noteBytes = Buffer.byteLength(JSON.stringify(note)) + 1;
      if (noteBytes > 8 * 1024 * 1024) throw new Error(`Note ${note.id} is too large to import`);
      if (bytes + noteBytes > 8 * 1024 * 1024) break;
      bytes += noteBytes;
      batch.push(note);
    }
    const result = await retryTransfer(() => apiRequest<ImportSummary>(profile, '/api/memories/import', {
      method: 'POST', body: JSON.stringify({ notes: batch, onConflict }),
    }));
    summary.imported += result.imported;
    summary.overwritten += result.overwritten;
    summary.skipped += result.skipped;
    offset += batch.length;
    progress(`Processed ${offset}/${notes.length} Markdown notes.`);
  }
  return summary;
}

export async function exportCloudNotes(profile: ClientProfile & { mode: 'cloud' }, dir: string): Promise<number> {
  await fs.mkdir(dir, { recursive: true });
  let count = 0;
  let after = '';
  for (;;) {
    const query = after ? `?${new URLSearchParams({ after })}` : '';
    const page = await retryTransfer(() => apiRequest<ExportPage>(profile, `/api/memories/export${query}`));
    for (const note of page.notes) {
      if (!noteIdSchema.safeParse(note.id).success || typeof note.markdown !== 'string') throw new Error('Invalid Markdown export response');
      const file = path.join(dir, `${note.id}.md`);
      const staged = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(staged, note.markdown, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await fs.rename(staged, file);
      } finally {
        await fs.rm(staged, { force: true });
      }
      count++;
    }
    if (page.next === null) return count;
    if (!noteIdSchema.safeParse(page.next).success || page.next <= after) throw new Error('Invalid Markdown export cursor');
    after = page.next;
  }
}
