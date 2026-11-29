import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/sync-diagnostics.mjs', import.meta.url));
const inspect = (path) => spawnSync(process.execPath, [script, path], { encoding: 'utf8' });

test('reports only diagnostic fields from the V2 store', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'private-account-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'operation.lock'), '');
  await writeFile(join(dir, 'baseline.json'), JSON.stringify({
    protocol: 2, revision: 8, gameId: 'private-game', scope: 'private-folder',
    files: [{ key: { relativePath: 'private-save' }, cloudHash: 'private-hash' }],
  }));
  await mkdir(join(dir, 'pending'));
  await mkdir(join(dir, 'recovery-123-00000000000000af'));
  const result = inspect(dir);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, /private/);
  const { observedAt, ...report } = JSON.parse(result.stdout);
  assert.equal(new Date(observedAt).toISOString(), observedAt);
  assert.deepEqual(report, {
    schemaVersion: 1, baseline: { state: 'readable', revision: 8, trackedEntries: 1 },
    pendingDirectory: true, retainedRecoveryDirectories: 1,
  });
});

test('distinguishes missing and malformed metadata and hides paths on failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'private-name-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const failure = inspect(dir);
  assert.equal(failure.status, 1);
  assert.doesNotMatch(failure.stderr, /private-name/);
  await writeFile(join(dir, 'operation.lock'), '');
  assert.deepEqual(JSON.parse(inspect(dir).stdout).baseline, { state: 'absent' });
  await writeFile(join(dir, 'baseline.json'), 'private malformed data');
  const result = inspect(dir);
  assert.deepEqual(JSON.parse(result.stdout).baseline, { state: 'invalid' });
  assert.doesNotMatch(result.stdout + result.stderr, /private/);
});
