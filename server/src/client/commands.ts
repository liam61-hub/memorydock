import * as path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { authDatabasePath, requireCloudNode } from '../cloud/options.js';
import type { ParsedArgs } from '../cli.js';
import type { WorkspaceIdentity } from '../core/auth-repository.js';
import { loadLocalSettings, saveLocalSettings } from '../local-config.js';
import { notesRoot } from '../storage/markdown-notes.js';
import { apiRequest } from './api.js';
import { importNotes, readImportNotes } from './markdown.js';
import { cloudProfile, hasCloudProfile, resolveProfile, validProfileName } from './profile.js';

type PromptSecret = (label: string) => Promise<string>;

export async function runProfileCommand(parsed: ParsedArgs, promptSecret: PromptSecret): Promise<void> {
  const [name] = parsed.positionals ?? [];
  if (parsed.subcommand === 'list') {
    const settings = loadLocalSettings();
    const active = settings.activeProfile ?? 'local';
    console.log(`${active === 'local' ? '*' : ' '} local`);
    for (const [label, profile] of Object.entries(settings.profiles ?? {})) {
      const origin = typeof profile?.url === 'string' && URL.canParse(profile.url) ? new URL(profile.url).origin : String(profile?.url ?? 'invalid');
      console.log(`${active === label ? '*' : ' '} ${label} (${origin})`);
    }
    return;
  }
  if (!name || !validProfileName(name)) throw new Error('Provide a profile name using letters, numbers, underscores or hyphens');
  if (parsed.subcommand === 'add') {
    if (name === 'local') throw new Error('The local profile is built in');
    if (!parsed.options.url) throw new Error('Usage: memorydock profile add <name> --url <https-origin>');
    if (hasCloudProfile(loadLocalSettings(), name)) throw new Error(`Profile already exists: ${name}`);
    const token = process.env.MEMORYDOCK_API_TOKEN || (await promptSecret('Personal access token: ')).trim();
    const profile = cloudProfile(name, parsed.options.url, token);
    const identity = await apiRequest<WorkspaceIdentity>(profile, '/api/auth/me');
    const settings = loadLocalSettings();
    if (hasCloudProfile(settings, name)) throw new Error(`Profile already exists: ${name}`);
    saveLocalSettings({ ...settings, profiles: { ...settings.profiles, [name]: { url: profile.url, token } } });
    console.log(`Profile ${name} added for ${identity.workspace}.`);
    return;
  }
  const settings = loadLocalSettings();
  if (parsed.subcommand === 'use') {
    if (name !== 'local' && !hasCloudProfile(settings, name)) throw new Error(`Unknown MemoryDock profile: ${name}`);
    saveLocalSettings({ ...settings, activeProfile: name });
    console.log(`Active profile: ${name}`);
    return;
  }
  if (parsed.subcommand === 'remove') {
    if (!hasCloudProfile(settings, name)) throw new Error(`Unknown cloud profile: ${name}`);
    const profiles = { ...settings.profiles };
    delete profiles[name];
    saveLocalSettings({ ...settings, profiles, activeProfile: settings.activeProfile === name ? 'local' : settings.activeProfile });
    console.log(`Profile ${name} removed.`);
    return;
  }
  throw new Error('Usage: memorydock profile list|add|use|remove');
}

async function askEmail(): Promise<string> {
  if (!stdin.isTTY) throw new Error('Provide an owner email with --email or CLOUD_INIT_EMAIL');
  const prompt = createInterface({ input: stdin, output: stdout });
  try { return (await prompt.question('Owner email: ')).trim(); }
  finally { prompt.close(); }
}

export async function runCloudCommand(parsed: ParsedArgs, promptSecret: PromptSecret): Promise<void> {
  if (parsed.subcommand === 'import') {
    const source = path.resolve(parsed.options.from || notesRoot());
    const onConflict = parsed.options['on-conflict'] ?? 'skip';
    if (onConflict !== 'skip' && onConflict !== 'overwrite') throw new Error('--on-conflict must be skip or overwrite');
    const notes = await readImportNotes(source, message => console.warn(message));
    if (parsed.flags.includes('--dry-run')) {
      console.log(`Dry run: ${notes.length} Markdown notes from ${source}. Conflict policy: ${onConflict}. History snapshots in .history/ are skipped.`);
      return;
    }
    const profile = resolveProfile(parsed.options.profile);
    if (profile.mode !== 'cloud') throw new Error('Select a cloud profile with --profile <name>');
    const summary = await importNotes(profile, notes, onConflict, console.log);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (parsed.subcommand !== 'token' && parsed.subcommand !== 'init') throw new Error('Usage: memorydock cloud init|token|import');
  requireCloudNode();
  const { SqliteAuthRepository } = await import('../cloud/sqlite-auth-repository.js');
  const repository = new SqliteAuthRepository(authDatabasePath());
  try {
    if (parsed.subcommand === 'init') {
      if (repository.owner()) throw new Error('Cloud workspace is already initialized');
      const email = parsed.options.email || process.env.CLOUD_INIT_EMAIL || await askEmail();
      const password = process.env.CLOUD_INIT_PASSWORD || await promptSecret('Owner password (at least 12 characters): ');
      if (!process.env.CLOUD_INIT_PASSWORD && password !== await promptSecret('Confirm owner password: ')) {
        throw new Error('Passwords do not match');
      }
      const identity = await repository.bootstrap(email, password);
      console.log(`Cloud workspace initialized for ${identity.email}.`);
      if (parsed.options['create-token']) console.log(repository.createToken(identity, parsed.options['create-token'], null).token);
      return;
    }
    const identity = repository.owner();
    if (!identity) throw new Error('Initialize the cloud workspace with memorydock cloud init');
    const [action, value] = parsed.positionals ?? [];
    if (action === 'create' && value) {
      const expires = parsed.options['expires-at'] ? Date.parse(parsed.options['expires-at']) : null;
      if (expires !== null && (!Number.isFinite(expires) || expires <= Date.now())) throw new Error('Provide a future ISO date for --expires-at');
      console.log(repository.createToken(identity, value, expires).token);
      return;
    }
    if (action === 'list') {
      console.log(JSON.stringify(repository.listTokens(identity), null, 2));
      return;
    }
    if (action === 'revoke' && value) {
      if (!repository.revokeToken(identity, value)) throw new Error('API token not found');
      console.log('API token revoked.');
      return;
    }
    throw new Error('Usage: memorydock cloud token create <name>|list|revoke <id>');
  } finally {
    repository.close();
  }
}
