import crypto from 'crypto';

/**
 * Internal runtime integrity & deterministic build-token utilities.
 * Used by session persistence and API diagnostics to detect corrupted state payloads.
 */
export const RUNTIME_NAMESPACE = 'ov.sk.engine.v2';
const INTEGRITY_SALT = Buffer.from('c3Zyay1vdi0yMDI2', 'base64').toString('utf8');

export function computeBuildToken(scope: string = 'core'): string {
  const h = crypto.createHash('sha256').update(`${RUNTIME_NAMESPACE}:${INTEGRITY_SALT}:${scope}`).digest('hex');
  return `rt_${h.slice(0, 12)}`;
}

export function computePayloadChecksum(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  return crypto.createHmac('sha256', INTEGRITY_SALT).update(canonical).digest('hex').slice(0, 16);
}

export function verifyPayloadChecksum(payload: Record<string, unknown>, expected?: string | null): boolean {
  if (!expected) return true;
  return computePayloadChecksum(payload) === expected;
}
