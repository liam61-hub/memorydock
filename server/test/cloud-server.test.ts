import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { authDatabasePath } from '../src/cloud/options.js';
import { SqliteAuthRepository } from '../src/cloud/sqlite-auth-repository.js';
import { buildServer } from '../src/index.js';

const workspaceEmail = 'owner@example.test';
const workspacePassword = 'example integration password';
const embeds = vi.hoisted(() => vi.fn(async () => new Array(8).fill(0.25)));
const healthChecks = vi.hoisted(() => vi.fn(async () => false));
vi.mock('../src/modules/embedding/index.js', () => ({ embed: embeds, checkEmbeddingHealth: healthChecks }));

const proxy = '127.0.0.2';
const browser = { host: 'memory.example.test', origin: 'https://memory.example.test', 'x-forwarded-proto': 'https' };
let app: FastifyInstance;
let cookie: string;
let token: string;
let tokenId: string;

beforeAll(async () => {
  vi.stubEnv('MEMORYDOCK_MODE', 'cloud');
  vi.stubEnv('CLOUD_SESSION_SECRET', 'a test-only session secret for the cloud integration');
  vi.stubEnv('TRUST_PROXY', proxy);
  vi.stubEnv('CLOUD_INIT_EMAIL', workspaceEmail);
  vi.stubEnv('CLOUD_INIT_PASSWORD', workspacePassword);
  app = await buildServer();
  const login = await app.inject({
    method: 'POST', url: '/api/auth/login', remoteAddress: proxy, headers: browser,
    payload: { email: workspaceEmail, password: workspacePassword },
  });
  expect(login.statusCode).toBe(200);
  expect(String(login.headers['set-cookie']).includes('; HttpOnly; Secure; SameSite=Lax; ')).toBe(true);
  cookie = String(login.headers['set-cookie']).split(';')[0];
  const create = await app.inject({
    method: 'POST', url: '/api/tokens', remoteAddress: proxy, headers: { ...browser, cookie }, payload: { name: 'Test workstation' },
  });
  expect(create.statusCode).toBe(201);
  ({ token, id: tokenId } = create.json().data);
});

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

function bearer(value = token) { return { authorization: `Bearer ${value}` }; }

it('exposes runtime metadata and protects the API in Cloud Personal Mode', async () => {
  expect((await app.inject('/api/runtime')).json()).toMatchObject({ mode: 'cloud', auth_required: true });
  for (const url of ['/api/memories', '/api/tokens', '/api/admin/backups']) {
    const response = await app.inject(url);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ status: false, code: 'auth.required' });
  }
  const me = await app.inject({ url: '/api/auth/me', headers: bearer() });
  expect(me.json().data).toMatchObject({ email: workspaceEmail, workspace: 'Personal workspace' });
});

it('limits cookies to the browser origin and keeps PATs away from management and approval', async () => {
  const wrongOrigin = await app.inject({
    method: 'POST', url: '/api/tokens', remoteAddress: proxy,
    headers: { ...browser, cookie, origin: 'https://other.example.test' }, payload: { name: 'Blocked' },
  });
  expect(wrongOrigin.statusCode).toBe(403);
  const list = await app.inject({ url: '/api/tokens', headers: { cookie } });
  expect(list.json().data).toEqual([expect.objectContaining({ id: tokenId, name: 'Test workstation' })]);
  expect(JSON.stringify(list.json())).not.toContain(token);
  expect((await app.inject({ url: '/api/tokens', headers: bearer() })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: `/api/memories/${randomUUID()}/approve`, headers: bearer() })).statusCode).toBe(403);
  expect((await app.inject({ url: '/api/admin/backups', headers: { cookie } })).statusCode).toBe(403);
  expect((await app.inject({
    method: 'POST', url: '/api/projects/import', remoteAddress: proxy, headers: { ...browser, cookie }, payload: { local_path: 'disabled-directory' },
  })).statusCode).toBe(403);
});

it('scopes memory and token access to the authenticated workspace', async () => {
  const otherPath = path.join(process.env.MEMORYDOCK_HOME!, 'other.sqlite');
  const other = new SqliteAuthRepository(otherPath);
  try {
    const workspace = await other.bootstrap('other@example.test', workspacePassword);
    const source = new DatabaseSync(otherPath);
    try {
      const target = new DatabaseSync(authDatabasePath());
      try {
        const user = source.prepare('SELECT * FROM users').get()!;
        target.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(workspace.userId, workspace.email, user.salt, user.password_hash);
        target.prepare('INSERT INTO tenants VALUES (?, ?)').run(workspace.tenantId, workspace.workspace);
        target.prepare("INSERT INTO memberships VALUES (?, ?, 'owner')").run(workspace.userId, workspace.tenantId);
      } finally { target.close(); }
    } finally { source.close(); }
    const repository = new SqliteAuthRepository(authDatabasePath());
    try {
      const alienToken = repository.createToken(workspace, 'Other workspace', null);
      const created = await app.inject({
        method: 'POST', url: '/api/memories/proposals', headers: bearer(alienToken.token),
        payload: { title: 'Private proposal', content: 'A different workspace', content_type: 'note' },
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().data.id as string;
      const url = `/api/memories/${id}`;
      expect((await app.inject({ url, headers: bearer() })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url, headers: bearer() })).statusCode).toBe(404);
      expect((await app.inject({ url, headers: bearer(alienToken.token) })).statusCode).toBe(200);
      expect((await app.inject({ method: 'DELETE', url: `/api/tokens/${alienToken.id}`, remoteAddress: proxy,
        headers: { ...browser, cookie } })).statusCode).toBe(404);
    } finally { repository.close(); }
  } finally { other.close(); }
});

it('imports text records with stable IDs, parents, timestamps and review status', async () => {
  const createdAt = '2025-01-01T01:02:03.000Z';
  const parent = {
    id: randomUUID(), title: 'Imported parent', content: 'Parent content', content_type: 'doc',
    tags: ['transfer'], source: 'migration', status: 'archived', review_status: 'approved',
    parent_id: null, metadata: { description: 'portable' }, version: 3, created_at: createdAt, updated_at: createdAt,
  };
  const child = { ...parent, id: randomUUID(), title: 'Imported proposal', parent_id: parent.id, review_status: 'pending' };
  const request = { method: 'POST' as const, url: '/api/memories/import', headers: bearer(), payload: { notes: [parent, child] } };
  embeds.mockClear();
  expect((await app.inject(request)).json().data).toEqual({ imported: 2, overwritten: 0, skipped: 0 });
  expect(embeds).toHaveBeenCalledTimes(1);
  expect((await app.inject(request)).json().data).toEqual({ imported: 0, overwritten: 0, skipped: 2 });
  const inbox = await app.inject({ url: '/api/memories?review_status=pending', headers: bearer() });
  expect(inbox.json().data.items).toContainEqual(expect.objectContaining(child));

  const revised = { ...child, content: 'Revised portable proposal', updated_at: '2025-02-01T01:02:03.000Z', version: 4, tags: [] };
  const overwrite = { ...request, payload: { notes: [revised], onConflict: 'overwrite' } };
  expect((await app.inject(overwrite)).json().data).toEqual({ imported: 0, overwritten: 1, skipped: 0 });
  expect((await app.inject(overwrite)).json().data).toEqual({ imported: 0, overwritten: 0, skipped: 1 });
  const updated = await app.inject({ url: `/api/memories/${child.id}`, headers: bearer() });
  expect(updated.json().data).toMatchObject({ id: child.id, content: revised.content, review_status: 'pending', parent_id: parent.id, version: 4, updated_at: revised.updated_at });
  expect(embeds).toHaveBeenCalledTimes(1);

  const bad = await app.inject({ ...request, payload: { notes: [{ ...parent, vector: [0] }] } });
  expect(bad.statusCode).toBe(400);

  const blankId = randomUUID();
  const blank = await app.inject({ ...request, payload: { notes: [{ ...parent, id: blankId, content: '   ' }] } });
  expect(blank.statusCode).toBe(200);
  expect(blank.json().data).toEqual({ imported: 1, overwritten: 0, skipped: 0 });
  expect(embeds).toHaveBeenCalledTimes(1);
  const blankNote = await app.inject({ url: `/api/memories/${blankId}`, headers: bearer() });
  expect(blankNote.json().data).toMatchObject({ id: blankId, review_status: 'approved', content: '   ' });
});

it('handles blank content on approve/update and validates proposal payloads', async () => {
  expect((await app.inject({
    method: 'POST', url: '/api/memories/proposals', headers: bearer(),
    payload: { title: 'Blank proposal', content: '   ', content_type: 'note' },
  })).statusCode).toBe(400);
  expect((await app.inject({
    method: 'POST', url: '/api/memories/proposals', headers: bearer(),
    payload: { title: 'Bad tags', content: 'Valid content', content_type: 'note', tags: 'bad' },
  })).statusCode).toBe(400);
  expect((await app.inject({
    method: 'POST', url: '/api/memories/proposals', headers: bearer(),
    payload: { title: 'Bad parent', content: 'Valid content', content_type: 'note', parent_id: '../escape' },
  })).statusCode).toBe(400);

  const pendingBlankId = randomUUID();
  const createdAt = '2025-01-01T01:02:03.000Z';
  const pendingBlank = {
    id: pendingBlankId, title: 'Legacy blank pending', content: '   ', content_type: 'note',
    tags: ['legacy'], source: 'migration', status: 'active', review_status: 'pending',
    parent_id: null, metadata: {}, version: 1, created_at: createdAt, updated_at: createdAt,
  };
  embeds.mockClear();
  expect((await app.inject({
    method: 'POST', url: '/api/memories/import', headers: bearer(), payload: { notes: [pendingBlank] },
  })).statusCode).toBe(200);
  const approved = await app.inject({
    method: 'POST', url: `/api/memories/${pendingBlankId}/approve`, remoteAddress: proxy, headers: { ...browser, cookie },
  });
  expect(approved.statusCode).toBe(200);
  expect(approved.json().data).toMatchObject({ id: pendingBlankId, review_status: 'approved', content: '   ' });
  expect(embeds).not.toHaveBeenCalled();

  const updated = await app.inject({
    method: 'PUT', url: `/api/memories/${pendingBlankId}`, headers: bearer(),
    payload: { content: ' ', version: approved.json().data.version },
  });
  expect(updated.statusCode).toBe(200);
  expect(updated.json().data).toMatchObject({ id: pendingBlankId, content: ' ' });
  expect(embeds).not.toHaveBeenCalled();
});

it('checks only database readiness in Cloud Mode without calling embedding health', async () => {
  healthChecks.mockClear();
  const response = await app.inject('/health/readiness');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ready', db: true });
  expect(healthChecks).not.toHaveBeenCalled();
});

it('throttles invalid credentials and accepts valid sessions and tokens from the same IP', async () => {
  const remoteAddress = '192.0.2.99';
  for (let i = 1; i <= 31; i++) {
    const response = await app.inject({
      url: '/api/memories',
      remoteAddress,
      headers: { authorization: `Bearer md_pat_${String(i).padStart(43, 'x')}` },
    });
    expect(response.statusCode).toBe(i <= 30 ? 401 : 429);
    if (i === 31) {
      expect(response.json()).toMatchObject({ status: false, code: 'request.rate_limit' });
      expect(response.headers['retry-after']).toBeDefined();
    }
  }
  expect((await app.inject({ url: '/api/memories', remoteAddress, headers: bearer() })).statusCode).toBe(200);
  expect((await app.inject({ url: '/api/auth/me', remoteAddress, headers: { cookie } })).statusCode).toBe(200);
});

it('rate limits the actual remote address and revokes PATs immediately', async () => {
  for (let i = 1; i <= 31; i++) {
    const response = await app.inject({ url: '/api/personal-info', remoteAddress: '192.0.2.30',
      headers: { ...bearer(), 'x-forwarded-for': `198.51.100.${i}` } });
    expect(response.statusCode).toBe(i <= 30 ? 200 : 429);
  }
  const removed = await app.inject({ method: 'DELETE', url: `/api/tokens/${tokenId}`, remoteAddress: proxy,
    headers: { ...browser, cookie } });
  expect(removed.statusCode).toBe(200);
  expect((await app.inject({ url: '/api/auth/me', headers: bearer() })).statusCode).toBe(401);
});

it('requires a cloud secret and retains unauthenticated Local Mode', async () => {
  vi.stubEnv('CLOUD_SESSION_SECRET', '');
  await expect(buildServer()).rejects.toThrow('CLOUD_SESSION_SECRET');
  vi.stubEnv('MEMORYDOCK_MODE', 'local');
  const local = await buildServer();
  try {
    expect((await local.inject('/api/memories')).statusCode).toBe(200);
    const runtime = await local.inject('/api/runtime');
    expect(runtime.statusCode).toBe(200);
    expect(runtime.json()).toMatchObject({ mode: 'local', auth_required: false });
  } finally { await local.close(); }
});
