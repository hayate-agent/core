/** The adapter rejected input before invoking any native delivery method. */
export class PreDeliveryError extends Error {
  readonly code = "PRE_DELIVERY_REJECTED";
}

/**
 * The native run of the current turn already settled (or the turn's delivery
 * window closed) before this input could be enqueued. The input is known NOT to
 * be in any native queue; the caller must run it as its own next turn instead of
 * letting it attach to an unrelated future native run.
 */
export class NativeTurnEndedError extends Error {}
