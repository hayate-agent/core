import type { Harness } from "./harness.js";
import type { OperatorRules } from "./operator-rules.js";
import type { PluginModule } from "./plugins.js";

export function operatorRulesPlugin(harness: Harness, rules: OperatorRules,
  isOperator: (key: string) => boolean, authorize: (evidence: object, signal?: AbortSignal) => Promise<boolean>,
  /** Superadmin authority of the current operator input: `elevated` = active /sudo; `holds` also without configured sudo. */
  superadmin: (key: string) => Promise<{ holds: boolean; elevated: boolean; elevation?: string; current?: () => boolean }> = async key => ({ holds: isOperator(key), elevated: false })): PluginModule {
  return { apiVersion: 1, activate(api) {
    api.registerTool({ name: "plugin_operator_rules",
      description: "Agent-wide durable rules, independent of chat memory and skills. Organize yourself: set your own rules whenever a lasting convention helps (e.g. where runbooks go), revise or remove them when wrong; no permission needed. For an enduring operator instruction in the current operator message, save its EXACT clause (not a paraphrase or quoted assistant assertion): it becomes an operator rule with precedence; the operator may mark it final. You may override a non-final operator rule only for a concrete reason; the operator is notified and has the last word. Pass the current book revision; reuse the same key for a correction. Successful persistence is not proof a separate skill or external document was corrected.",
      parameters: { type: "object", additionalProperties: false, required: ["action"], properties: {
        action: { type: "string", enum: ["list", "set", "remove"] }, key: { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$", description: "Stable rule key: lowercase letters, digits and hyphens; no dots or underscores. Reuse the same key when correcting a rule." }, text: { type: "string", maxLength: 2000 }, final: { type: "boolean", description: "Operator only, and only when the operator explicitly says so: true = the agent may not override this rule; false = lift that. Omit to keep the current status." }, expectedRevision: { type: "integer", minimum: 0 },
      } },
      async execute(args, ctx) {
        if (args.action === "list") return JSON.stringify(rules.snapshot());
        if (!["set", "remove"].includes(String(args.action))) throw Error("Invalid operator rule action");
        const state = harness.sessions.get(ctx.sessionKey), input = state?.current;
        if (!input || state?.cancelling === input) throw Error("No active turn for this rule change");
        const stillCurrent = () => harness.sessions.get(ctx.sessionKey)?.current === input && !ctx.signal?.aborted &&
          !harness.stopping && !harness.sessions.get(ctx.sessionKey)?.stopPending && harness.sessions.get(ctx.sessionKey)?.cancelling !== input;
        const operator = isOperator(ctx.sessionKey), level = operator ? await superadmin(ctx.sessionKey) : { holds: false, elevated: false };
        const result = await rules.apply(input, { key: args.key as string, text: args.text as string | undefined,
          expectedRevision: args.expectedRevision as number, remove: args.action === "remove", ...(typeof args.final === "boolean" ? { final: args.final } : {}) }, evidence => authorize(evidence, ctx.signal), stillCurrent, operator, level.holds, level.elevated,
          // An elevated change needs the same active elevation at publication (not merely "sudo now disabled").
          { check: async () => { const now = await superadmin(ctx.sessionKey); return level.elevated ? now.elevated && now.elevation === level.elevation : now.holds; },
            // Synchronous: the same elevation, or (non-elevated) sudo still unconfigured. Linearization:
            // a change fully authorized while sudo was unconfigured is valid by design (every operator then
            // holds superadmin authority); a `sudo setup` racing the rename by milliseconds orders the change
            // before the setup. This grants no authority the actor did not hold at decision time, and the
            // agent cannot run `sudo setup` (local interactive terminal only).
            commit: () => level.current ? level.current() : !level.elevated });
        // The operator keeps the last word: an override's notice is published with the change and delivered by the host.
        // The persisted rule comes first: a long book must not push the readback of this change out of bounded evidence.
        const saved = result.book.rules.find(rule => rule.key === args.key);
        return JSON.stringify({ changed: args.action === "remove" ? { key: args.key, removed: !saved } : saved ?? { key: args.key, missing: true },
          ...result.book, ...(result.overridden ? { operatorNotified: result.overridden.key } : {}) });
      },
    });
  } };
}
