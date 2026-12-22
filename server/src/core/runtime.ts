import { isIP } from 'node:net';

export type RuntimeMode = 'local' | 'cloud';

export function runtimeMode(env: NodeJS.ProcessEnv = process.env): RuntimeMode {
  const mode = env.MEMORYDOCK_MODE ?? 'local';
  if (mode !== 'local' && mode !== 'cloud') throw new Error('MEMORYDOCK_MODE must be local or cloud');
  return mode;
}

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
}
