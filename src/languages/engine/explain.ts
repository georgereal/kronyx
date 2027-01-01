/** Finds the failures in an output by a language's patterns (`reads.failure`) and has its rules explain them. For languages
 *  whose rules need no code of their own; Java's failureHelp.ts does more. vscode-free, pure. */
import type { Rules } from "./files";
import { answer, everywhere, pattern, type Failure, type MessageRule } from "./messages";

const bare = (n: string): string => n.split(".").pop()!.replace(/(?:Exception|Error)$/, "");

/** The last one is the one that ended the run; the ones before it are how it came to that. */
export const failuresIn = (patterns: readonly string[], output: string): Failure[] =>
	patterns.flatMap((p) => [...output.matchAll(everywhere(p))].map((m) => ({ name: bare(m.groups!.name!), msg: (m.groups!.message ?? "").trim() }))).reverse();

export const explainer = (rules: Rules, patterns: readonly string[]) => (output: string, only?: "command" | "beside", hit?: (r: MessageRule) => void, context = output): string | undefined => {
	const whole = { name: "", msg: output };
	const beside = () => rules.failure.filter((r) => r.beside).flatMap((r) => answer([r], whole, {}, {}, hit) ?? []);
	if (only === "beside") return beside().join(" ") || undefined;
	const command = answer(rules.command, whole, {}, {}, hit);
	if (command || only === "command") return command;
	const own = ((): string | undefined => {
		const named = rules.failure.filter((r) => r.name && (!r.seen || pattern(r.seen).test(context)));
		for (const f of failuresIn(patterns, output)) { const said = answer(named, f, {}, {}, hit); if (said) return said; }
		return answer(rules.failure.filter((r) => !r.name && !r.beside), whole, {}, {}, hit);
	})();
	return [own, ...beside()].filter(Boolean).join(" ") || undefined;
};
