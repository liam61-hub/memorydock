#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { resolveProfile } from './client/profile.js';
import type { EmbeddingProvider } from './local-config.js';

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return true;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
export interface ParsedArgs {
  command: 'serve' | 'mcp' | 'service' | 'init' | 'doctor' | 'export' | 'profile' | 'cloud' | 'rebuild-notes' | 'migrate-storage' | 'reembed' | 'version' | 'help';
  flags: string[];
  /** `--name value` pairs (e.g. { from: '<path>' }). */
  options: Record<string, string>;
  subcommand?: string;
  positionals?: string[];
}
export function parseCliArgs(argv: string[]): ParsedArgs {
  const [cmd, ...rest] = argv;
  const hasSubcommand = cmd === 'service' || cmd === 'profile' || cmd === 'cloud';
  const subcommand = hasSubcommand ? rest.shift() : undefined;
  const flags: string[] = [];
  const options: Record<string, string> = Object.create(null);
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    flags.push(arg);
    if (!arg.startsWith('--')) continue;
    if (['--yes', '--backup', '--dry-run', '--help'].includes(arg)) continue;
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('-')) continue;
    options[arg.slice(2)] = value;
    i += 1;
  }
  if (cmd === '--version' || cmd === '-v') return { command: 'version', flags, options };
  if (hasSubcommand || ['serve', 'mcp', 'init', 'doctor', 'export', 'rebuild-notes', 'migrate-storage', 'reembed'].includes(cmd || '')) {
    return { command: cmd as ParsedArgs['command'], flags, options, ...(hasSubcommand && { subcommand }), ...(positionals.length && { positionals }) };
  }
  return { command: 'help', flags, options };
}
function printHelp(): void { console.log(`MemoryDock — local-first AI agent memory

Usage:
  memorydock init            Configure and test an embedding provider
  memorydock serve           Start the API and memory console
  memorydock mcp [--profile <name>]
                             Start the stdio MCP adapter for a profile
  memorydock service install Register a Windows user task for on-demand startup
  memorydock service remove  Remove the Windows user task
  memorydock doctor [--profile <name>]
                             Print local storage or cloud workspace health
  memorydock export [--profile <name>] <path>
                             Copy Markdown notes to a portable directory
  memorydock profile list|add|use|remove
  memorydock cloud init [--email <email>] [--create-token <name>]
  memorydock cloud token create|list|revoke
  memorydock cloud import [--from <dir>] [--profile <name>] [--dry-run]
                          [--on-conflict skip|overwrite]
  memorydock rebuild-notes --yes
                             Rebuild Markdown notes from the memory index
  memorydock migrate-storage --from <path> --yes
                             Move a pre-2.0 index into ~/.memorydock
                             (stop "memorydock serve" first)
  memorydock reembed --yes   Rebuild vectors with the configured model
`); }
function printVersion(): void { console.log((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version); }
async function promptSecret(prompt: string): Promise<string> {
  if (!input.isTTY) throw new Error('Secret input requires an interactive terminal or the documented environment variable');
  output.write(prompt);
  input.setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    const value: string[] = [];
    const decoder = new StringDecoder('utf8');
    const cleanup = () => { input.off('data', onData); input.setRawMode(false); input.pause(); };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (const char of stripVTControlCharacters(text)) {
        if (char === '\r' || char === '\n') {
          cleanup(); output.write('\n'); resolve(value.join('')); return;
        }
        if (char === '\u0003') { cleanup(); output.write('\n'); reject(new Error('Configuration cancelled')); return; }
        if (char === '\b' || char === '\u007f') { if (value.pop()) output.write('\b \b'); continue; }
        if (char >= ' ') { value.push(char); output.write('*'); }
      }
    };
    input.on('data', onData);
  });
}
async function runReembed(flags: string[]): Promise<void> {
  if (!flags.includes('--yes')) throw new Error('This rebuilds vectors in place; rerun with --yes.');
  const [{ createBackup }, { buildLanceReembedContext, reembedAll }] = await Promise.all([
    import('./modules/backup/index.js'),
    import('./modules/reembed/index.js'),
  ]);
  if (flags.includes('--backup')) await createBackup();
  const result = await reembedAll(await buildLanceReembedContext(console.log));
  console.log(`Re-embed complete: ${result.entries} entries, ${result.chunks} chunks.`);
}
async function runInit(): Promise<void> {
  if (!input.isTTY) throw new Error('memorydock init requires an interactive terminal');
  const rl = createInterface({ input, output });
  let readlineClosed = false;
  try {
    const raw = (await rl.question('Embedding provider (ollama/openai/compatible) [ollama]: ')).trim() || 'ollama';
    if (!['ollama', 'openai', 'compatible'].includes(raw)) throw new Error('Choose ollama, openai, or compatible');
    const provider = raw as EmbeddingProvider;
    const defaultBase = provider === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'https://api.openai.com/v1';
    const baseUrl = (await rl.question(`Base URL [${defaultBase}]: `)).trim() || defaultBase;
    const defaultModel = provider === 'ollama' ? 'nomic-embed-text' : 'text-embedding-3-small';
    const model = (await rl.question(`Embedding model [${defaultModel}]: `)).trim() || defaultModel;
    const defaultDim = provider === 'ollama' ? 768 : 1536;
    const dim = Number((await rl.question(`Embedding dimension [${defaultDim}]: `)).trim() || String(defaultDim));
    if (!Number.isInteger(dim) || dim < 1) throw new Error('Embedding dimension must be a positive integer');
    rl.close();
    readlineClosed = true;
    const apiKey = provider === 'ollama' ? '' : await promptSecret('API key: ');
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/embeddings`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) }, body: JSON.stringify({ model, input: 'MemoryDock configuration check' }), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Provider test failed: ${response.status} ${await response.text()}`);
    const result = await response.json() as { data?: Array<{ embedding?: number[] }> };
    const actualDim = result.data?.[0]?.embedding?.length;
    if (!actualDim) throw new Error('Provider test returned no embedding');
    if (actualDim !== dim) throw new Error(`Provider returned dimension ${actualDim}; run init again with that dimension`);
    const { loadLocalSettings, saveLocalSettings } = await import('./local-config.js');
    console.log(`Configuration saved to ${saveLocalSettings({ ...loadLocalSettings(), embedding: { provider, baseUrl, apiKey, model, dim } })}`);
    console.log('Restart any running "memorydock serve" process to apply this configuration.');
  } finally { if (!readlineClosed) rl.close(); }
}
async function runDoctor(profileName?: string): Promise<void> {
  const profile = resolveProfile(profileName);
  if (profile.mode === 'cloud') {
    const { apiRequest } = await import('./client/api.js');
    const identity = await apiRequest<{ workspace: string; tenantId: string }>(profile, '/api/auth/me');
    console.log(JSON.stringify({ profile: profile.name, mode: profile.mode, url: profile.url, workspace: identity.workspace, tenantId: identity.tenantId }, null, 2));
    return;
  }
  const [{ configuredEmbedding, userDataDir }, { notesRoot }, { config }, { getTable }] = await Promise.all([
    import('./local-config.js'),
    import('./storage/markdown-notes.js'),
    import('./config.js'),
    import('./db/lancedb.js'),
  ]);
  const embedding = configuredEmbedding();
  const root = notesRoot();
  const notesExist = await fs.stat(root).then(() => true).catch(() => false);
  const indexExists = await fs.stat(config.lancedb.path).then(() => true).catch(() => false);
  const entries = indexExists ? await (await getTable()).countRows() : 0;
  console.log(JSON.stringify({
    home: userDataDir(),
    index_path: config.lancedb.path,
    index_path_exists: indexExists,
    memory_entry_count: entries,
    notes_path: root,
    notes_path_exists: notesExist,
    backups_path: path.join(userDataDir(), 'backups'),
    migrations_path: path.join(userDataDir(), 'migrations'),
    embedding: embedding ? { provider: embedding.provider, baseUrl: embedding.baseUrl, model: embedding.model, dim: embedding.dim, apiKey: embedding.apiKey ? 'configured' : 'not required' } : 'not configured',
  }, null, 2));
}
async function runExport(parsed: ParsedArgs): Promise<void> {
  const [destination] = parsed.positionals ?? [];
  if (!destination) throw new Error('Usage: memorydock export <directory>');
  const profile = resolveProfile(parsed.options.profile);
  const dir = path.resolve(destination);
  if (profile.mode === 'cloud') {
    const { exportCloudNotes } = await import('./client/markdown.js');
    const count = await exportCloudNotes(profile, dir);
    console.log(`Exported ${count} Markdown notes to ${dir}`);
    return;
  }
  const { notesRoot } = await import('./storage/markdown-notes.js');
  const root = notesRoot();
  await fs.cp(root, dir, { recursive: true, force: true, filter: source => {
    const relative = path.relative(root, source);
    const [top, child] = relative.split(path.sep);
    return !relative || top === '.history' || (!child && top.endsWith('.md'));
  } });
  console.log(`Exported Markdown notes to ${dir}`);
}
async function runRebuildNotes(flags: string[]): Promise<void> {
  if (!flags.includes('--yes')) throw new Error('This creates Markdown mirrors of existing entries; rerun with --yes.');
  const [{ getTable }, { writeMarkdownNote, notesRoot }, { fromRow }] = await Promise.all([
    import('./db/lancedb.js'),
    import('./storage/markdown-notes.js'),
    import('./db/schema.js'),
  ]);
  const table = await getTable();
  const count = await table.countRows();
  const rows = count === 0 ? [] : await table.query().limit(count).toArray();
  for (const row of rows) await writeMarkdownNote(fromRow(row));
  console.log(`Migrated ${rows.length} entries to ${notesRoot()}`);
}
async function runMigrateStorage(parsed: ParsedArgs): Promise<void> {
  if (!parsed.flags.includes('--yes')) throw new Error('Storage migration requires explicit confirmation; rerun with --yes.');
  const source = parsed.options.from;
  if (!source) throw new Error('Usage: memorydock migrate-storage --from <path> --yes (stop "memorydock serve" first)');
  const { migrateStorage } = await import('./storage/migrate-storage.js');
  const result = await migrateStorage(source);
  console.log(JSON.stringify(result, null, 2));
}
async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.flags.includes('--help')) { printHelp(); return; }
  for (const option of ['profile', 'url', 'email', 'create-token', 'expires-at', 'from', 'on-conflict']) {
    if (parsed.flags.includes(`--${option}`) && !Object.hasOwn(parsed.options, option)) throw new Error(`--${option} requires a value`);
  }
  switch (parsed.command) {
    case 'serve': await (await import('./index.js')).startServer(); return;
    case 'mcp': await (await import('./mcp.js')).runMcp(resolveProfile(parsed.options.profile)); return;
    case 'service': {
      const { installServiceTask, removeServiceTask } = await import('./service-task.js');
      if (parsed.subcommand === 'install') { await installServiceTask(); console.log('MemoryDock on-demand service task installed.'); return; }
      if (parsed.subcommand === 'remove') { await removeServiceTask(); console.log('MemoryDock on-demand service task removed.'); return; }
      throw new Error('Usage: memorydock service install|remove');
    }
    case 'init': await runInit(); return;
    case 'doctor': await runDoctor(parsed.options.profile); return;
    case 'export': await runExport(parsed); return;
    case 'profile': await (await import('./client/commands.js')).runProfileCommand(parsed, promptSecret); return;
    case 'cloud': await (await import('./client/commands.js')).runCloudCommand(parsed, promptSecret); return;
    case 'rebuild-notes': await runRebuildNotes(parsed.flags); return;
    case 'migrate-storage': await runMigrateStorage(parsed); return;
    case 'reembed': await runReembed(parsed.flags); return;
    case 'version': printVersion(); return;
    default: printHelp(); return;
  }
}
if (isMainModule()) main().catch(error => { console.error(`memorydock: ${(error as Error).message}`); process.exit(1); });
