import type { Inbound } from "./types.js";

/**
 * Trusted operator surfaces besides configured admin identities (operator decision 2026-12-01):
 * the attached local console and the authenticated WebUI. The WebUI gateway (`webui`) and its
 * workspace channel (`workspaces`) only admit locally bound or identity-authenticated operator
 * sessions and set these fixed senders themselves; a remote messenger user cannot produce them
 * because the reply channel is assigned by the receiving adapter. Superadmin authority still
 * requires /sudo when it is configured.
 */
const OPERATOR_SURFACES: Readonly<Record<string, string>> = Object.freeze({ webui: "webui:local", workspaces: "operator" });

export function operatorSurface(input: Pick<Inbound, "replyTo" | "sender">): boolean {
  const channel = input.replyTo?.channel;
  if (channel === "console") return true;
  return !!channel && Object.hasOwn(OPERATOR_SURFACES, channel) && input.sender === OPERATOR_SURFACES[channel];
}

/** Operator identity of an input: console, authenticated WebUI, or a configured admin sender. */
export function isOperatorInput(input: Pick<Inbound, "replyTo" | "sender">, admins: readonly string[]): boolean {
  return operatorSurface(input) || !!input.sender && admins.includes(input.sender);
}

/** Same for a `<channel>:<sender>` actor string (budget grants, /sudo sessions). */
export function isOperatorActor(actor: string, admins: readonly string[]): boolean {
  if (actor === "console:local") return true;
  const split = actor.indexOf(":");
  if (split < 0) return false;
  const channel = actor.slice(0, split), sender = actor.slice(split + 1);
  return operatorSurface({ replyTo: { channel, target: "" }, sender }) || admins.includes(sender);
}
