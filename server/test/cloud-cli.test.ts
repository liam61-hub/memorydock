import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it, vi } from 'vitest';
import { orderNotes } from '../src/client/markdown.js';
import { cloudProfile, resolveProfile } from '../src/client/profile.js';
import { parseMarkdownNote, type TransferNote } from '../src/core/markdown-transfer.js';
import { buildServer } from '../src/index.js';
import { saveLocalSettings } from '../src/local-config.js';
import { writeMarkdownNote } from '../src/storage/markdown-notes.js';

vi.mock('../src/modules/embedding/index.js', () => ({
  embed: async () => new Array(8).fill(0.1), checkEmbeddingHealth: async () => true,
}));

const run = promisify(execFile);
const fixedDate = '2025-03-10T04:05:06.000Z';

function note(values: Partial<TransferNote> = {}): TransferNote {
  return {
    id: randomUUID(), title: 'Parent memo', content: '# Portable Markdown\n\nA portable cloud migration note.',
    content_type: 'doc', tags: ['transfer'], source: 'local', status: 'archived', review_status: 'approved',
    parent_id: null, metadata: { format: 'markdown' }, version: 3, created_at: fixedDate, updated_at: fixedDate,
    ...values,
  };
}

it('orders parents before children and warns when detaching missing or cyclic relationships', () => {
  const a = note();
  const b = note({ parent_id: a.id });
  const missing = note({ parent_id: randomUUID() });
  const warn = vi.fn();
  expect(orderNotes([b, a, missing], warn)).toEqual([a, b, { ...missing, parent_id: null }]);
  const cycle = orderNotes([{ ...a, parent_id: b.id }, b], warn);
  expect(cycle).toEqual([{ ...b, parent_id: null }, { ...a, parent_id: b.id }]);
  expect(warn).toHaveBeenCalledTimes(2);
});

it('applies environment, command, stored default and local profile precedence', () => {
  const credential = `md_pat_${'a'.repeat(43)}`;
  const url = 'https://memory.example.test';
  saveLocalSettings({ activeProfile: 'stored', profiles: { stored: { url, token: credential }, env: { url, token: credential } } });
  const saved = { url: process.env.MEMORYDOCK_API_URL, token: process.env.MEMORYDOCK_API_TOKEN, profile: process.env.MEMORYDOCK_PROFILE };
  try {
    delete process.env.MEMORYDOCK_API_URL;
    delete process.env.MEMORYDOCK_API_TOKEN;
    delete process.env.MEMORYDOCK_PROFILE;
    expect(resolveProfile().name).toBe('stored');
    expect(resolveProfile('local').name).toBe('local');
    process.env.MEMORYDOCK_PROFILE = 'env';
    expect(resolveProfile('local').name).toBe('env');
    process.env.MEMORYDOCK_API_URL = url;
    process.env.MEMORYDOCK_API_TOKEN = credential;
    expect(resolveProfile('local').name).toBe('environment');
    expect(() => cloudProfile('bad', 'http://memory.example.test', credential)).toThrow('HTTPS');
  } finally {
    for (const [key, value] of Object.entries({ MEMORYDOCK_API_URL: saved.url, MEMORYDOCK_API_TOKEN: saved.token, MEMORYDOCK_PROFILE: saved.profile })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

it('lists saved non-HTTPS LAN profiles without requiring the insecure override', async () => {
  const configPath = path.join(process.env.MEMORYDOCK_HOME!, 'lan-config.json');
  const previousConfig = process.env.MEMORYDOCK_CONFIG_PATH;
  const previousInsecure = process.env.MEMORYDOCK_ALLOW_INSECURE_HTTP;
  const previousProfile = process.env.MEMORYDOCK_PROFILE;
  const previousUrl = process.env.MEMORYDOCK_API_URL;
  const previousToken = process.env.MEMORYDOCK_API_TOKEN;
  const credential = `md_pat_${'b'.repeat(43)}`;
  try {
    process.env.MEMORYDOCK_CONFIG_PATH = configPath;
    delete process.env.MEMORYDOCK_ALLOW_INSECURE_HTTP;
    delete process.env.MEMORYDOCK_PROFILE;
    delete process.env.MEMORYDOCK_API_URL;
    delete process.env.MEMORYDOCK_API_TOKEN;
    saveLocalSettings({ profiles: { lan: { url: 'http://192.0.2.10:40889', token: credential } } });
    const listed = await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'profile', 'list'], {
      env: { ...process.env, MEMORYDOCK_CONFIG_PATH: configPath, MEMORYDOCK_ALLOW_INSECURE_HTTP: '' }, timeout: 20_000,
    });
    expect(listed.stdout).toContain('lan (http://192.0.2.10:40889)');
    expect(() => resolveProfile('lan')).toThrow('HTTPS');
  } finally {
    if (previousConfig === undefined) delete process.env.MEMORYDOCK_CONFIG_PATH; else process.env.MEMORYDOCK_CONFIG_PATH = previousConfig;
    if (previousInsecure === undefined) delete process.env.MEMORYDOCK_ALLOW_INSECURE_HTTP; else process.env.MEMORYDOCK_ALLOW_INSECURE_HTTP = previousInsecure;
    if (previousProfile === undefined) delete process.env.MEMORYDOCK_PROFILE; else process.env.MEMORYDOCK_PROFILE = previousProfile;
    if (previousUrl === undefined) delete process.env.MEMORYDOCK_API_URL; else process.env.MEMORYDOCK_API_URL = previousUrl;
    if (previousToken === undefined) delete process.env.MEMORYDOCK_API_TOKEN; else process.env.MEMORYDOCK_API_TOKEN = previousToken;
  }
});

it('runs cloud CLI profile, Markdown round trip and all five MCP tools through stdio', async () => {
  const root = process.env.MEMORYDOCK_HOME!;
  const source = process.env.MEMORYDOCK_NOTES_PATH!;
  const destination = path.join(root, 'portable');
  const config = path.join(root, 'client', 'config.json');
  const database = path.join(root, 'auth.sqlite');
  const email = 'migration@example.test';
  const password = 'test migration password';
  const parent = note();
  const child = note({ title: 'Portable proposal', parent_id: parent.id, review_status: 'pending' });
  const blank = note({ title: 'Legacy empty project', content: '', content_type: 'project' });
  await writeMarkdownNote({ ...parent, tenant_id: 'default', vector: [] });
  await writeMarkdownNote({ ...child, tenant_id: 'default', vector: [] });
  await writeMarkdownNote({ ...blank, tenant_id: 'default', vector: [] });

  const env: Record<string, string> = {
    MEMORYDOCK_CONFIG_PATH: config, MEMORYDOCK_NOTES_PATH: source, MEMORYDOCK_HOME: path.join(root, 'client'),
    CLOUD_AUTH_DB_PATH: database, CLOUD_INIT_EMAIL: email, CLOUD_INIT_PASSWORD: password,
  };
  const args = ['--import', 'tsx', 'src/cli.ts'];
  const cli = (command: string[], settings: Record<string, string> = {}) => run(process.execPath, [...args, ...command], {
    env: { ...process.env, ...env, MEMORYDOCK_PROFILE: '', MEMORYDOCK_API_URL: '', MEMORYDOCK_API_TOKEN: '', ...settings }, timeout: 20_000,
  });
  const initialized = await cli(['cloud', 'init', '--create-token', 'fixture']);
  const token = initialized.stdout.trim().split(/\r?\n/).at(-1)!;
  const tokens = JSON.parse((await cli(['cloud', 'token', 'list'])).stdout) as { id: string }[];
  vi.stubEnv('MEMORYDOCK_MODE', 'cloud');
  vi.stubEnv('CLOUD_SESSION_SECRET', 'test migration session secret of adequate length');
  vi.stubEnv('CLOUD_AUTH_DB_PATH', database);
  vi.stubEnv('MEMORYDOCK_NOTES_PATH', path.join(root, 'cloud-notes'));
  const app = await buildServer();
  const client = new Client({ name: 'cloud-mcp-test', version: '1.0.0' });
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    await cli(['profile', 'add', 'remote', '--url', url], { MEMORYDOCK_API_TOKEN: token });
    await cli(['profile', 'use', 'remote']);
    const doctor = JSON.parse((await cli(['doctor'])).stdout);
    expect(doctor).toMatchObject({ mode: 'cloud', profile: 'remote', workspace: 'Personal workspace' });

    const dryRun = await cli(['cloud', 'import', '--dry-run', '--from', source]);
    expect(dryRun.stdout).toContain('Dry run: 3 Markdown notes');
    await expect(cli(['cloud', 'import', '--from', '--profile', 'remote'])).rejects.toThrow('--from requires a value');
    const migrated = await cli(['cloud', 'import', '--profile', 'remote', '--from', source]);
    expect(migrated.stdout).toContain('"imported": 3');
    const repeated = await cli(['cloud', 'import', '--from', source]);
    expect(repeated.stdout).toContain('"skipped": 3');
    await cli(['export', '--profile', 'remote', destination]);
    expect(parseMarkdownNote(await fs.readFile(path.join(destination, `${parent.id}.md`), 'utf8'))).toEqual(parent);
    expect(parseMarkdownNote(await fs.readFile(path.join(destination, `${child.id}.md`), 'utf8'))).toEqual(child);
    expect(parseMarkdownNote(await fs.readFile(path.join(destination, `${blank.id}.md`), 'utf8'))).toEqual(blank);

    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [...args, 'mcp', '--profile', 'remote'], cwd: process.cwd(), stderr: 'ignore',
      env: { MEMORYDOCK_CONFIG_PATH: config, MEMORYDOCK_HOME: env.MEMORYDOCK_HOME, MEMORYDOCK_LAUNCH_MODE: 'off' },
    }));
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
      'list_memories', 'propose_memory', 'push_memory', 'search_memory', 'update_memory',
    ]);
    async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError ?? false).toBe(false);
      const content = response.content as { text: string }[];
      return JSON.parse(content[0].text) as T;
    }
    const pushed = await call<{ id: string }>('push_memory', { title: 'Remote push', content: 'Relevant remote push content.' });
    const updated = await call<{ content: string }>('update_memory', { id: pushed.id, append_content: ' Updated.' });
    expect(updated.content).toContain('Updated.');
    const proposed = await call<{ id: string }>('propose_memory', { title: 'Remote proposal', content: 'The cloud MCP created a proposal.' });
    const listed = await call<{ items: { id: string }[] }>('list_memories', {});
    expect(listed.items.map(entry => entry.id)).toContain(pushed.id);
    expect(listed.items.map(entry => entry.id)).not.toContain(proposed.id);
    const results = await call<{ items: { entry: { id: string } }[] }>('search_memory', { query: 'remote push' });
    expect(results.items.map(item => item.entry.id)).toContain(pushed.id);
    expect(results.items.map(item => item.entry.id)).not.toContain(proposed.id);

    await cli(['cloud', 'token', 'revoke', tokens[0].id]);
    const denied = await client.callTool({ name: 'list_memories', arguments: {} });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain('401');
    await cli(['profile', 'remove', 'remote']);
    expect((await cli(['profile', 'list'])).stdout.trim()).toBe('* local');
  } finally {
    await client.close();
    await app.close();
    vi.unstubAllEnvs();
  }
}, 60_000);
