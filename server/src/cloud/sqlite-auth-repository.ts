import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { AuthRepository, CloudIdentity, TokenInfo, WorkspaceIdentity } from '../core/auth-repository.js';

export const SESSION_SECONDS = 12 * 60 * 60;
export const emailSchema = z.email().max(254);
export const passwordSchema = z.string().min(12).max(256);
export const tokenNameSchema = z.string().trim().min(1).max(100);

const deriveKey = promisify(scrypt);
const dummySalt = randomBytes(16);
const dummyKey = randomBytes(64);
const TOKEN_COLUMNS = 'id, name, prefix, created_at, expires_at, last_used_at';
const IDENTITY_COLUMNS = 'u.id AS userId, u.email, t.id AS tenantId, t.name AS workspace';
const MEMBERSHIP_JOIN = `JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id`;

function tokenInfo(row: Record<string, unknown>): TokenInfo {
  return {
    id: String(row.id), name: String(row.name), prefix: String(row.prefix),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    expiresAt: row.expires_at == null ? null : new Date(Number(row.expires_at)).toISOString(),
    lastUsedAt: row.last_used_at == null ? null : new Date(Number(row.last_used_at)).toISOString(),
  };
}

export class SqliteAuthRepository implements AuthRepository {
  private readonly db: DatabaseSync;

  constructor(file: string, private readonly sessionSecret?: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL');
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private migrate(): void {
    this.transaction(() => {
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 1) return;
      if (version !== 0) throw new Error('Unsupported cloud authentication database version');
      this.db.exec(`
        CREATE TABLE tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
        CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL) STRICT;
        CREATE TABLE memberships (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role = 'owner'),
          PRIMARY KEY (user_id, tenant_id)
        ) STRICT;
        CREATE TABLE api_tokens (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          name TEXT NOT NULL, prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL, expires_at INTEGER CHECK (expires_at > created_at), last_used_at INTEGER,
          FOREIGN KEY (user_id, tenant_id) REFERENCES memberships(user_id, tenant_id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX tokens_by_membership ON api_tokens(user_id, tenant_id, created_at);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
          session_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL,
          FOREIGN KEY (user_id, tenant_id) REFERENCES memberships(user_id, tenant_id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX sessions_by_expiration ON sessions(expires_at);
        PRAGMA user_version = 1;
      `);
    });
  }

  owner(): WorkspaceIdentity | undefined {
    return this.db.prepare(`SELECT ${IDENTITY_COLUMNS} FROM memberships m ${MEMBERSHIP_JOIN} ORDER BY u.rowid LIMIT 1`)
      .get() as WorkspaceIdentity | undefined;
  }

  async bootstrap(email: string, password: string): Promise<WorkspaceIdentity> {
    const normalized = emailSchema.parse(email.trim().toLowerCase());
    passwordSchema.parse(password);
    const salt = randomBytes(16);
    const hash = (await deriveKey(password, salt, 64) as Buffer).toString('hex');
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw new Error('Cloud workspace is already initialized');
      const identity = { tenantId: randomUUID(), userId: randomUUID(), email: normalized, workspace: 'Personal workspace' };
      this.db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(identity.userId, normalized, salt.toString('hex'), hash);
      this.db.prepare('INSERT INTO tenants VALUES (?, ?)').run(identity.tenantId, identity.workspace);
      this.db.prepare("INSERT INTO memberships VALUES (?, ?, 'owner')").run(identity.userId, identity.tenantId);
      return identity;
    });
  }

  async login(email: string, password: string): Promise<WorkspaceIdentity | undefined> {
    const row = this.db.prepare(`SELECT ${IDENTITY_COLUMNS}, u.salt, u.password_hash FROM memberships m ${MEMBERSHIP_JOIN} WHERE u.email = ? LIMIT 1`)
      .get(email.trim().toLowerCase());
    const salt = row ? Buffer.from(String(row.salt), 'hex') : dummySalt;
    const expected = row ? Buffer.from(String(row.password_hash), 'hex') : dummyKey;
    const key = await deriveKey(password, salt, 64) as Buffer;
    if (!timingSafeEqual(key, expected) || !row) return undefined;
    return { tenantId: String(row.tenantId), userId: String(row.userId), email: String(row.email), workspace: String(row.workspace) };
  }

  private sessionHash(value: string): string {
    if (!this.sessionSecret) throw new Error('Session signing key is unavailable');
    return createHmac('sha256', this.sessionSecret).update(value).digest('hex');
  }

  createSession(identity: WorkspaceIdentity): string {
    const session = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), identity.userId, identity.tenantId, this.sessionHash(session), now + SESSION_SECONDS * 1000);
    return session;
  }

  authenticateSession(secret: string): CloudIdentity | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) return undefined;
    const row = this.db.prepare(`SELECT ${IDENTITY_COLUMNS}, s.id AS credentialId FROM sessions s
      JOIN memberships m ON m.user_id = s.user_id AND m.tenant_id = s.tenant_id ${MEMBERSHIP_JOIN}
      WHERE s.session_hash = ? AND s.expires_at > ?`).get(this.sessionHash(secret), Date.now()) as Omit<CloudIdentity, 'kind'> | undefined;
    return row && { ...row, kind: 'session' };
  }

  revokeSession(identity: CloudIdentity): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ? AND tenant_id = ?')
      .run(identity.credentialId, identity.userId, identity.tenantId);
  }

  createToken(identity: WorkspaceIdentity, name: string, expiresAt: number | null): TokenInfo & { token: string } {
    const id = randomUUID();
    const token = `md_pat_${randomBytes(32).toString('base64url')}`;
    const prefix = token.slice(0, 15);
    const now = Date.now();
    this.db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(id, identity.userId, identity.tenantId, tokenNameSchema.parse(name), prefix, createHash('sha256').update(token).digest('hex'), now, expiresAt);
    return { ...tokenInfo({ id, name: name.trim(), prefix, created_at: now, expires_at: expiresAt }), token };
  }

  listTokens(identity: WorkspaceIdentity): TokenInfo[] {
    return this.db.prepare(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC, id`)
      .all(identity.userId, identity.tenantId).map(tokenInfo);
  }

  revokeToken(identity: WorkspaceIdentity, id: string): boolean {
    return Number(this.db.prepare('DELETE FROM api_tokens WHERE user_id = ? AND tenant_id = ? AND id = ?')
      .run(identity.userId, identity.tenantId, id).changes) > 0;
  }

  authenticateToken(token: string): CloudIdentity | undefined {
    if (!/^md_pat_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const now = Date.now();
    const hash = createHash('sha256').update(token).digest('hex');
    const row = this.db.prepare(`SELECT ${IDENTITY_COLUMNS}, p.id AS credentialId FROM api_tokens p
      JOIN memberships m ON m.user_id = p.user_id AND m.tenant_id = p.tenant_id ${MEMBERSHIP_JOIN}
      WHERE p.token_hash = ? AND (p.expires_at IS NULL OR p.expires_at > ?)`)
      .get(hash, now) as Omit<CloudIdentity, 'kind'> | undefined;
    if (!row) return undefined;
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)')
      .run(now, row.credentialId, now - 60_000);
    return { ...row, kind: 'pat' };
  }

  close(): void { this.db.close(); }
}
