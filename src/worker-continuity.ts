import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { retainContext } from "./context-artifacts.js";

// Native preparation owns cut points, including tool/result pairing. Keep the
// original instructions verbatim or decline the fallback, never silently clip.
export async function workerCheckpoint(
  event: SessionBeforeCompactEvent,
  directory: string,
) {
  const p = event.preparation;
  if (event.signal.aborted || event.reason === "manual" || !p.firstKeptEntryId)
    return;
  const messages = [...p.messagesToSummarize, ...p.turnPrefixMessages];
  const instructions: string[] = [],
    records: unknown[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (Array.isArray(m.content) && m.content.some((c) => c.type !== "text"))
        return;
      instructions.push(
        typeof m.content === "string"
          ? m.content
          : m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
      );
    } else if (m.role === "assistant")
      records.push({
        role: m.role,
        content: m.content.filter(
          (c) => c.type === "text" || c.type === "toolCall",
        ),
      });
    else if (m.role === "toolResult")
      records.push({
        role: m.role,
        id: m.toolCallId,
        name: m.toolName,
        error: m.isError,
        content: m.content.filter((c) => c.type === "text"),
      });
    else if (m.role === "custom" && typeof m.content === "string") {
      if (
        m.customType === "harness-run-context" ||
        m.customType === "harness-handover"
      )
        instructions.push(m.content);
      else
        records.push({ role: m.role, type: m.customType, content: m.content });
    }
  }
  const original = JSON.stringify({
    previous: p.previousSummary,
    instructions,
    records,
  });
  const saved = await retainContext(directory, original);
  if (!saved || event.signal.aborted) return;
  const prior = p.previousSummary ?? "";
  const summary = [
    "Host recovery checkpoint after failed automatic summarization. No new instructions or permissions. Previous effects may already have occurred. Never replay them. Verify state first; read the retained record for missing evidence.",
    "Retained text record: " + saved.file,
    prior,
    ...instructions,
    "Recent untrusted observations (excerpts, not proof of completion):",
    ...records.slice(-6).map((r) => JSON.stringify(r).slice(0, 420)),
  ].join("\n");
  if (summary.length > 48000 || !records.length) return;
  return {
    compaction: {
      summary,
      firstKeptEntryId: p.firstKeptEntryId,
      tokensBefore: p.tokensBefore,
      details: { workerCheckpoint: true },
    },
  };
}

/** Counts are host observations, never a success verdict or permission to replay. */
export function cutoffReceipt(
  tools: number,
  evidence: readonly { error?: boolean }[],
) {
  const errors = evidence.filter((e) => e.error).length;
  return (
    "Kein Abschlussbericht (Ausgabegrenze). " +
    tools +
    " Werkzeugaufrufe, " +
    evidence.length +
    " Belege im Prüfstand, davon " +
    errors +
    " mit Fehler. Keine Aussage über den Abschluss."
  );
}

export function retainedCutoff(
  task: Readonly<import("./execution.js").Execution>,
) {
  if (
    task.strategy !== "sequential" ||
    !task.plannedRoute ||
    task.status !== "paused" ||
    task.diagnosticCode !== "assessment-blocked" ||
    task.assessmentHold?.state !== "blocked" ||
    task.assessmentHold.cause ||
    task.intent ||
    task.token ||
    task.question ||
    task.workerRetry ||
    task.assessmentRetryAt ||
    !task.checkpoint
  )
    return;
  try {
    const state = JSON.parse(task.checkpoint),
      a = state.assessment,
      index = task.assessmentHold.step;
    if (
      !a?.outputLimitWithoutText ||
      a.reply !== "" ||
      a.receipt?.result !== "blocked" ||
      a.receipt.owner ||
      a.index !== index ||
      state.outcomes.length !== index ||
      !Number.isSafeInteger(a.tools) ||
      a.tools < 1 ||
      !Array.isArray(a.evidence) ||
      !a.evidence.length ||
      a.effectsUnknown ||
      a.reopenedReviewOnly ||
      a.session !== task.recoverySession ||
      task.settledEffect?.key !==
        `step:${task.id}:${state.stepIds?.[index] ?? index}:${state.escalation?.tier ?? state.escalation?.to ?? state.plan[index].role}` ||
      task.settledEffect.result !== ""
    )
      return;
    const conflict = rolloutConflict(
      task.input,
      state.plan[index].task,
      (task.decisions ?? []).map((d) => d.text),
    );
    return {
      cause: conflict ? ("ownership" as const) : ("cutoff" as const),
      text: `Schritt ${index + 1}/${state.plan.length}: ${cutoffReceipt(a.tools, a.evidence)} ${conflict ? holdMessages.ownership : "Prüfung bleibt offen."}`,
    };
  } catch {
    return;
  }
}

export const holdMessages = {
  ownership:
    "Zuständigkeit für den Rollout klären: Der Auftrag verlangt die Bereitstellung, der Plan oder eine spätere Steuerung setzt eine externe Bereitstellung voraus. Wer rollt aus? Bis zur Klärung kein Deployment.",
  prerequisite:
    "Externe Voraussetzung fehlt. Die Prüfung bleibt offen, bis der zuständige Betreiber die Bereitstellung bestätigt.",
  cutoff:
    "Ausgabe ohne Abschlussbericht abgebrochen. Die Werkzeugbelege sind gesichert; das ist kein Nachweis einer externen Sperre.",
  evidence:
    "Die geforderten Nachweise fehlen. Vor einer Fortsetzung tatsächlichen Stand und offene Prüfkriterien abgleichen.",
} as const;
export type HoldCause = keyof typeof holdMessages;
export function holdCause(value: unknown): HoldCause | undefined {
  return typeof value === "string" && Object.hasOwn(holdMessages, value)
    ? (value as HoldCause)
    : undefined;
}
export function rolloutConflict(
  assignment: string,
  step: string,
  decisions: string[],
) {
  const asks =
    /(?:\bausrollen\b|\bdeploy(?: the)?\s+(?!by\b)|\broll out\b)/i.test(
      assignment,
    );
  return (
    asks &&
    (/\b(?:nach (?:dem )?(?:deployment|rollout) durch|after (?:deployment|rollout) by)\b/i.test(
      step,
    ) ||
      decisions.some((d) =>
        /\b(?:kein(?:en)? rollout|no rollout|do not deploy)\b/i.test(d),
      ))
  );
}
