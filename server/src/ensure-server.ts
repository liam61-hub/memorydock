import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { localApiUrl } from './client/profile.js';
import { isLoopback } from './core/runtime.js';
import { startServiceTask } from './service-task.js';

interface Startup {
  promise: Promise<void>;
  starting: boolean;
  listeners: Set<() => void>;
}
const startups = new Map<string, Startup>();

async function isReady(apiUrl: string): Promise<boolean> {
  try {
    const response = await fetch(new URL('/health/liveness', apiUrl), {
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok) return false;
    const body = await response.json() as { status?: string };
    return body.status === 'alive';
  } catch {
    return false;
  }
}

function startDirectly(target: URL): { error: Error | undefined } {
  const state: { error: Error | undefined } = { error: undefined };
  const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), 'serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, MEMORYDOCK_MODE: 'local', HOST: target.hostname.replace(/^\[|\]$/g, ''), PORT: target.port || '80' },
  });
  child.on('error', error => { state.error = error; });
  child.unref();
  return state;
}

async function startAndWait(apiUrl: string): Promise<void> {
  const target = new URL(apiUrl);
  if (!isLoopback(target.hostname) || target.protocol !== 'http:') {
    throw new Error(`MemoryDock API at ${apiUrl} is unavailable. Start the target server before calling this tool.`);
  }

  const mode = process.env.MEMORYDOCK_LAUNCH_MODE || (process.platform === 'win32' ? 'task' : 'direct');
  if (!['task', 'direct', 'off'].includes(mode)) throw new Error(`Invalid MEMORYDOCK_LAUNCH_MODE: ${mode}`);
  if (mode === 'off') throw new Error('MemoryDock service is unavailable. Run "memorydock serve" from your user shell.');

  let direct: { error: Error | undefined } | undefined;
  if (mode === 'task') {
    try {
      await startServiceTask();
    } catch (error) {
      if (await isReady(apiUrl)) return;
      throw new Error(`Could not start MemoryDock service task: ${(error as Error).message}. Run "memorydock service install" once in a normal PowerShell, or run "memorydock serve" there.`, { cause: error });
    }
  } else {
    direct = startDirectly(target);
  }

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (direct?.error) throw new Error(`Could not start MemoryDock API: ${direct.error.message}`);
    if (await isReady(apiUrl)) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`MemoryDock API did not start at ${apiUrl} within 30 seconds. Run "memorydock serve" in a user terminal for startup logs.`);
}

/** Share one startup attempt between MCP connection and concurrent tool calls. */
export function ensureServerRunning(onStarting?: () => void, apiUrl = process.env.MEMORYDOCK_API_URL || localApiUrl()): Promise<void> {
  const pending = startups.get(apiUrl);
  if (pending) {
    if (onStarting) pending.listeners.add(onStarting);
    if (pending.starting) onStarting?.();
    return pending.promise;
  }
  const listeners = new Set(onStarting ? [onStarting] : []);
  const state: Startup = { listeners, starting: false, promise: Promise.resolve() };
  state.promise = isReady(apiUrl).then(async ready => {
    if (ready) return;
    state.starting = true;
    for (const listener of listeners) listener();
    await startAndWait(apiUrl);
  }).finally(() => {
    startups.delete(apiUrl);
  });
  startups.set(apiUrl, state);
  return state.promise;
}
