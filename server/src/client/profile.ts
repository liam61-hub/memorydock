import 'dotenv/config';
import { isLoopback } from '../core/runtime.js';
import { loadLocalSettings, type LocalSettings } from '../local-config.js';

export type ClientProfile = { name: string; url: string } & ({ mode: 'local' } | { mode: 'cloud'; token: string });

export function localApiUrl(): string {
  const host = process.env.HOST || '127.0.0.1';
  const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${hostname}:${process.env.PORT || '40889'}`;
}

function parseOrigin(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use a MemoryDock API origin, for example https://memory.example.com');
  }
  return url;
}

export function cloudProfile(name: string, value: string, token: string | undefined): ClientProfile & { mode: 'cloud' } {
  const url = parseOrigin(value);
  if (url.protocol !== 'https:' && !isLoopback(url.hostname) && process.env.MEMORYDOCK_ALLOW_INSECURE_HTTP !== '1') {
    throw new Error('A non-loopback cloud profile requires HTTPS');
  }
  if (!token || !/^md_pat_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('A valid MemoryDock personal access token is required');
  return { mode: 'cloud', name, url: url.origin, token };
}

export function validProfileName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,39}$/i.test(name);
}

export function hasCloudProfile(settings: Partial<LocalSettings>, name: string): boolean {
  return Object.hasOwn(settings.profiles ?? {}, name);
}

export function resolveProfile(cliName?: string): ClientProfile {
  const { MEMORYDOCK_API_URL: envUrl, MEMORYDOCK_API_TOKEN: envToken, MEMORYDOCK_PROFILE: envName } = process.env;
  if (envUrl && envToken) return cloudProfile('environment', envUrl, envToken);

  const settings = loadLocalSettings();
  const name = envName || cliName || settings.activeProfile || 'local';
  if (name === 'local') {
    if (envToken) throw new Error('Set MEMORYDOCK_API_URL or select a cloud profile when using MEMORYDOCK_API_TOKEN');
    const url = parseOrigin(envUrl || localApiUrl());
    if (!isLoopback(url.hostname)) throw new Error('Local Mode requires a loopback API URL. Select or configure a cloud profile for remote access.');
    return { mode: 'local', name, url: url.origin };
  }
  if (!hasCloudProfile(settings, name)) throw new Error(`Unknown MemoryDock profile: ${name}`);
  const entry = settings.profiles![name];
  return cloudProfile(name, entry.url, envToken || entry.token);
}
