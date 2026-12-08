import { createHash } from 'node:crypto';

/** Fixed-size conservative episode membership. Collisions may require explicit
 * reconciliation, never falsely mark a consumed justification as novel. Recent
 * readable identity windows can roll over without purchasing replay authority. */
const BYTES = 512;
function bits(identity: string): number[] {
  const hash = createHash('sha256').update(identity).digest();
  return [0, 4, 8, 12].map(offset => hash.readUInt32BE(offset) % (BYTES * 8));
}
export function validReviewFilter(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{1024}$/.test(value);
}
export function reviewConsumed(filter: string | undefined, identity: string): boolean {
  if (filter === undefined) return false;
  if (!validReviewFilter(filter)) return true; // malformed history never admits effects
  const bytes = Buffer.from(filter, 'hex');
  return bits(identity).every(bit => (bytes[bit >> 3]! & 1 << (bit & 7)) !== 0);
}
export function consumeReview(filter: string | undefined, identity: string): string {
  const bytes = filter === undefined ? Buffer.alloc(BYTES) : validReviewFilter(filter) ? Buffer.from(filter, 'hex') : Buffer.alloc(BYTES, 255);
  for (const bit of bits(identity)) bytes[bit >> 3] = bytes[bit >> 3]! | 1 << (bit & 7);
  return bytes.toString('hex');
}
