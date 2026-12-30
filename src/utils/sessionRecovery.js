const CIPHER_FAILURE_WINDOW_MS = 60_000;
const CIPHER_RESTART_COOLDOWN_MS = 5 * 60_000;
const CIPHER_FAILURE_THRESHOLD = 3;

export function trackCiphertextFailure(state, now = Date.now()) {
  const recentFailures = (state.cipherFailureTimes || [])
    .filter(timestamp => now - timestamp <= CIPHER_FAILURE_WINDOW_MS);
  recentFailures.push(now);
  state.cipherFailureTimes = recentFailures;

  if (recentFailures.length < CIPHER_FAILURE_THRESHOLD || state.cipherRepairDone) return false;
  if (Number.isFinite(state.lastCipherRestartAt)
      && now - state.lastCipherRestartAt < CIPHER_RESTART_COOLDOWN_MS) return false;

  state.cipherRepairDone = true;
  state.lastCipherRestartAt = now;
  return true;
}

export function resetCiphertextFailures(state) {
  state.cipherFailureTimes = [];
  state.cipherRepairDone = false;
}
