import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

/** Writes a Compose data-volume archive to stdout while the service is stopped. */
async function archiveCloudVolume(): Promise<void> {
  const data = '/data';
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'memorydock-backup-'));
  try {
    const db = new DatabaseSync(path.join(data, 'cloud-auth.sqlite'), { readOnly: true });
    try {
      await backup(db, path.join(scratch, 'cloud-auth.sqlite'));
    } finally { db.close(); }

    const args = ['-czf', '-', '-C', scratch, 'cloud-auth.sqlite'];
    for (const name of ['notes', 'index']) {
      try {
        if (!(await stat(path.join(data, name))).isDirectory()) throw new Error(`Invalid data directory: ${name}`);
        args.push('-C', data, name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await mkdir(path.join(scratch, name));
        args.push('-C', scratch, name);
      }
    }
    await new Promise<void>((resolve, reject) => {
      const process = spawn('tar', args, { stdio: ['ignore', 'inherit', 'inherit'] });
      process.once('error', reject);
      process.once('exit', code => code === 0 ? resolve() : reject(new Error('Could not write cloud backup archive')));
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

await archiveCloudVolume();
