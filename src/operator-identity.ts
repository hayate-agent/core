import type { Inbound } from "./types.js";

/**
 * Operator identity (operator decision 2026-12-01: the authenticated WebUI counts as operator).
 * Trusted surfaces: the attached local console, and inputs the host stamped at channel ingress
 * because the receiving adapter declared that sender as its authenticated operator
 * (`Channel.operatorSender`). Channel names alone grant nothing. Configured admin senders remain
 * operators. Superadmin authority still requires /sudo when it is configured.
 */
export function operatorSurface(input: Pick<Inbound, "replyTo" | "source" | "operatorSurface">): boolean {
  return input.replyTo?.channel === "console" || input.source === "channel" && input.operatorSurface === true;
}

/** Operator identity of an input: console, a declared operator surface, or a configured admin sender. */
export function isOperatorInput(input: Pick<Inbound, "replyTo" | "source" | "operatorSurface" | "sender">, admins: readonly string[]): boolean {
  return operatorSurface(input) || !!input.sender && admins.includes(input.sender);
}

/** Same for a `<channel>:<sender>` actor string (budget grants). `surfaceSender` resolves a live
 * channel's declared operator sender. */
export function isOperatorActor(actor: string, admins: readonly string[], surfaceSender: (channel: string) => string | undefined = () => undefined): boolean {
  if (actor === "console:local") return true;
  const split = actor.indexOf(":");
  if (split < 0) return false;
  const channel = actor.slice(0, split), sender = actor.slice(split + 1);
  const declared = surfaceSender(channel);
  return !!declared && declared === sender || admins.includes(sender);
}
