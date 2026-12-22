import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateTenantId } from '../core/tenant-context.js';
import { userDataDir } from '../local-config.js';
import type { MemoryEntry } from '../types.js';

function quote(value: string): string { return JSON.stringify(value); }

function frontmatter(entry: MemoryEntry): string {
  return [
    '---', `id: ${quote(entry.id)}`, `title: ${quote(entry.title)}`,
    `content_type: ${quote(entry.content_type)}`, `tags: ${JSON.stringify(entry.tags)}`,
    `source: ${quote(entry.source)}`, `status: ${quote(entry.status)}`,
    `review_status: ${quote(entry.review_status || 'approved')}`,
    `parent_id: ${entry.parent_id ? quote(entry.parent_id) : 'null'}`,
    `metadata: ${JSON.stringify(entry.metadata)}`, `version: ${entry.version}`,
    `created_at: ${quote(entry.created_at)}`, `updated_at: ${quote(entry.updated_at)}`,
    '---', '',
  ].join('\n');
}

export function notesRoot(): string {
  return path.resolve(process.env.MEMORYDOCK_NOTES_PATH || path.join(userDataDir(), 'notes'));
}

export function tenantNotesRoot(tenantId: string): string {
  validateTenantId(tenantId);
  return tenantId === 'default' ? notesRoot() : path.join(notesRoot(), tenantId);
}

export function notePath(id: string, tenantId = 'default'): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id)) throw new Error('Invalid note ID');
  return path.join(tenantNotesRoot(tenantId), `${id}.md`);
}

export async function writeMarkdownNote(entry: MemoryEntry, keepHistory = true): Promise<void> {
  const root = tenantNotesRoot(entry.tenant_id);
  const file = notePath(entry.id, entry.tenant_id);
  await fs.mkdir(root, { recursive: true });
  if (keepHistory && entry.version > 1) {
    const historyDir = path.join(root, '.history', entry.id);
    await fs.mkdir(historyDir, { recursive: true });
    try { await fs.copyFile(file, path.join(historyDir, `v${entry.version - 1}.md`)); } catch { /* New note. */ }
  }
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(staged, `${frontmatter(entry)}${entry.content.trimEnd()}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await fs.rename(staged, file);
  } finally {
    await fs.rm(staged, { force: true });
  }
}

export async function removeMarkdownNote(id: string, tenantId = 'default'): Promise<void> {
  await fs.rm(notePath(id, tenantId), { force: true });
}
