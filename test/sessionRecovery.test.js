import assert from 'node:assert/strict';
import test from 'node:test';
import { resetCiphertextFailures, trackCiphertextFailure } from '../src/utils/sessionRecovery.js';

test('restarts after three ciphertext failures within one minute', () => {
  const state = {};
  assert.equal(trackCiphertextFailure(state, 10_000), false);
  assert.equal(trackCiphertextFailure(state, 20_000), false);
  assert.equal(trackCiphertextFailure(state, 30_000), true);
  assert.equal(trackCiphertextFailure(state, 30_001), false);
});

test('expires old failures and rate-limits socket repair attempts', () => {
  const state = {};
  assert.equal(trackCiphertextFailure(state, 10_000), false);
  assert.equal(trackCiphertextFailure(state, 69_999), false);
  assert.equal(trackCiphertextFailure(state, 70_001), false);

  resetCiphertextFailures(state);
  assert.equal(trackCiphertextFailure(state, 80_000), false);
  assert.equal(trackCiphertextFailure(state, 81_000), false);
  assert.equal(trackCiphertextFailure(state, 82_000), true);

  resetCiphertextFailures(state);
  assert.equal(trackCiphertextFailure(state, 90_000), false);
  assert.equal(trackCiphertextFailure(state, 91_000), false);
  assert.equal(trackCiphertextFailure(state, 92_000), false);

  resetCiphertextFailures(state);
  assert.equal(trackCiphertextFailure(state, 400_001), false);
  assert.equal(trackCiphertextFailure(state, 400_002), false);
  assert.equal(trackCiphertextFailure(state, 400_003), true);
});
