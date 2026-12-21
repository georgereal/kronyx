/**
 * Applies a rule set's mode to one registered steering rule (vscode-free).
 *   enforce → the rule runs as coded.
 *   note    → its refusals and questions become advisory notes; the call goes through.
 *   off     → the rule never decides anything.
 * The rule's own logic is untouched; only its verdict is reshaped, so overrides cannot change what a rule detects.
 */
import type { HookRule } from "../core/contracts/ports";
import type { RuleMode } from "./ruleSet";

export function applyRuleMode<Ctx>(rule: HookRule<Ctx>, mode: RuleMode | undefined): HookRule<Ctx> {
	if (!mode || mode === "enforce") return rule;
	return {
		...rule,
		async decide(ctx: Ctx) {
			if (mode === "off") return { kind: "allow" } as const;
			const decision = await rule.decide(ctx);
			if (decision.kind === "deny") return { kind: "note", text: `[${rule.id} is advisory in this run] ${decision.reason}` } as const;
			if (decision.kind === "ask") return { kind: "note", text: `[${rule.id} is advisory in this run] ${decision.question}` } as const;
			return decision;
		},
	};
}
