// Read-only diagnostic snapshot for one local Sync V2 game store.
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

async function inspectBaseline(store) {
  const path = join(store, 'baseline.json');
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) return { state: 'unsupported' };
    const baseline = JSON.parse(await readFile(path, 'utf8'));
    if (baseline?.protocol !== 2) return { state: 'unsupported' };
    if (!Number.isSafeInteger(baseline.revision) || baseline.revision < 0 ||
        !Array.isArray(baseline.files)) return { state: 'invalid' };
    return { state: 'readable', revision: baseline.revision, trackedEntries: baseline.files.length };
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    return { state: error instanceof SyntaxError ? 'invalid' : 'unreadable' };
  }
}

async function collect(store) {
  const entries = await readdir(store, { withFileTypes: true });
  if (!entries.some(entry => entry.name === 'operation.lock' && entry.isFile())) {
    throw new Error('unrecognized store');
  }
  return {
    schemaVersion: 1,
    observedAt: new Date().toISOString(),
    baseline: await inspectBaseline(store),
    pendingDirectory: entries.some(entry => entry.name === 'pending' && entry.isDirectory()),
    retainedRecoveryDirectories: entries.filter(entry =>
      entry.isDirectory() && /^recovery-\d+-[0-9a-f]{16}$/.test(entry.name)).length,
  };
}

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/sync-diagnostics.mjs <sync-v2 game directory>');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(await collect(process.argv[2]), null, 2));
  } catch {
    // Native errors can contain paths and account/game identifiers.
    console.error('Cannot inspect this game store. Select its readable Sync V2 directory.');
    process.exitCode = 1;
  }
}
