import { isIP } from 'node:net';
import * as path from 'node:path';
import { userDataDir } from '../local-config.js';

export interface CloudOptions {
  dbPath: string;
  sessionSecret: string;
  trustProxy: false | string[];
  corsOrigin?: string;
  initEmail?: string;
  initPassword?: string;
}

export function authDatabasePath(): string {
  return path.resolve(process.env.CLOUD_AUTH_DB_PATH || path.join(userDataDir(), 'cloud-auth.sqlite'));
}

export function requireCloudNode(): void {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('Cloud Personal Mode requires Node.js 22.13.0 or later');
}

function trustedProxies(value: string | undefined): CloudOptions['trustProxy'] {
  if (!value || value === 'false') return false;
  const proxies = value.split(',').map(proxy => proxy.trim());
  for (const proxy of proxies) {
    const [address, bits, extra] = proxy.split('/');
    const version = isIP(address);
    if (version === 0 || extra !== undefined || (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) < 1 || Number(bits) > (version === 4 ? 32 : 128)))) {
      throw new Error('TRUST_PROXY must contain explicit proxy IP addresses or restricted CIDR ranges');
    }
  }
  return proxies;
}

export function cloudOptions(): CloudOptions {
  requireCloudNode();
  const sessionSecret = process.env.CLOUD_SESSION_SECRET ?? '';
  if (Buffer.byteLength(sessionSecret) < 32) throw new Error('CLOUD_SESSION_SECRET must be at least 32 bytes');
  if ((process.env.CLOUD_ALLOW_SIGNUP ?? 'false') !== 'false') throw new Error('CLOUD_ALLOW_SIGNUP must be false in Cloud Personal Mode');

  const corsOrigin = process.env.CLOUD_CORS_ORIGIN || undefined;
  if (corsOrigin) {
    const parsed = URL.canParse(corsOrigin) ? new URL(corsOrigin) : undefined;
    if (parsed?.protocol !== 'https:' || parsed.origin !== corsOrigin) {
      throw new Error('CLOUD_CORS_ORIGIN must be a single HTTPS origin');
    }
  }
  return {
    dbPath: authDatabasePath(), sessionSecret, corsOrigin,
    trustProxy: trustedProxies(process.env.TRUST_PROXY),
    initEmail: process.env.CLOUD_INIT_EMAIL, initPassword: process.env.CLOUD_INIT_PASSWORD,
  };
}
