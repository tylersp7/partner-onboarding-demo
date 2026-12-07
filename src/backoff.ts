export interface BackoffPolicy {
  /** Delay ceiling for the first retry, in ms. */
  baseMs: number;
  /** No delay is ever longer than this. */
  maxMs: number;
  /** Attempts per run, the first call included. */
  maxAttempts: number;
}

/**
 * Exponential backoff with "equal jitter": the ceiling doubles per failed
 * attempt (capped at maxMs); half of it is fixed and half is random, so delays
 * grow until the cap and many clients retrying at once spread out.
 *
 * @param failedAttempt the attempt that just failed, starting at 1
 * @param random a source in [0, 1); injected so tests are deterministic
 */
export function backoffDelay(
  failedAttempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(policy.maxMs, policy.baseMs * 2 ** (failedAttempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}
