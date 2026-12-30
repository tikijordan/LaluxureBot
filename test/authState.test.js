import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { useDynamicMultiFileAuthState } from '../src/utils/authState.js';

test('persists Signal keys before scheduling the session backup', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'laluxure-auth-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  let backupRequests = 0;
  const { state } = await useDynamicMultiFileAuthState(folder, () => {
    backupRequests++;
  });
  const key = { marker: 'persisted' };

  await state.keys.set({ session: { 'peer.0': key } });

  assert.equal(backupRequests, 1);
  assert.deepEqual(await state.keys.get('session', ['peer.0']), { 'peer.0': key });
  assert.deepEqual(await readdir(folder), ['session-peer.0.json']);
});
