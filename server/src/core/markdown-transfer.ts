import { z } from 'zod';

export const IMPORT_BATCH_SIZE = 20;
export const noteIdSchema = z.uuid();
const timestamp = z.iso.datetime({ offset: true });

export const transferNoteSchema = z.strictObject({
  id: noteIdSchema, title: z.string().min(1).max(500),
  content: z.string().max(500_000),
  content_type: z.enum(['project', 'note', 'article', 'doc', 'personal_info']),
  tags: z.array(z.string()), source: z.string(), status: z.enum(['active', 'archived']),
  review_status: z.enum(['pending', 'approved']), parent_id: noteIdSchema.nullable(),
  metadata: z.record(z.string(), z.unknown()), version: z.number().int().positive(),
  created_at: timestamp, updated_at: timestamp,
});

export type TransferNote = z.infer<typeof transferNoteSchema>;
export type ImportSummary = Record<'imported' | 'overwritten' | 'skipped', number>;
export interface ExportPage {
  notes: { id: string; markdown: string }[];
  next: string | null;
}

/** MemoryDock frontmatter uses one JSON value per line, a YAML-compatible subset. */
export function parseMarkdownNote(markdown: string): TransferNote {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
  if (!match) throw new Error('Missing MemoryDock frontmatter');
  const pairs = match[1].split(/\r?\n/).map(line => {
    const field = /^([a-z_]+):\s*(.+)$/.exec(line);
    if (!field || field[1] === 'content') throw new Error('Invalid MemoryDock frontmatter');
    return [field[1], JSON.parse(field[2]) as unknown] as const;
  });
  const fields = Object.fromEntries(pairs);
  if (Object.keys(fields).length !== pairs.length) throw new Error('Duplicate MemoryDock frontmatter field');
  return transferNoteSchema.parse({
    tags: [], source: '', status: 'active', review_status: 'approved', parent_id: null, metadata: {}, version: 1,
    ...fields, content: match[2].replace(/\r?\n$/, ''),
  });
}
