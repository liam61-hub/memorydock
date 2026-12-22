import type { TenantContext } from './tenant-context.js';

export interface WorkspaceIdentity extends TenantContext {
  userId: string;
  email: string;
  workspace: string;
}

export interface CloudIdentity extends WorkspaceIdentity {
  kind: 'session' | 'pat';
  credentialId: string;
}

export interface TokenInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

export interface AuthRepository {
  owner(): WorkspaceIdentity | undefined;
  bootstrap(email: string, password: string): Promise<WorkspaceIdentity>;
  login(email: string, password: string): Promise<WorkspaceIdentity | undefined>;
  createSession(identity: WorkspaceIdentity): string;
  authenticateSession(secret: string): CloudIdentity | undefined;
  revokeSession(identity: CloudIdentity): void;
  createToken(identity: WorkspaceIdentity, name: string, expiresAt: number | null): TokenInfo & { token: string };
  listTokens(identity: WorkspaceIdentity): TokenInfo[];
  revokeToken(identity: WorkspaceIdentity, id: string): boolean;
  authenticateToken(token: string): CloudIdentity | undefined;
  close(): void;
}
