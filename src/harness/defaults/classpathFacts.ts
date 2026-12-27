/**
 * classpath.facts (steering rule, tier-scoped via the control matrix). After the
 * run's first tool result, and after any read that shows imports, the real public
 * signatures of the classes involved are injected as a note: what the project's
 * dependencies actually expose, read from the class files. Only the classes the
 * task or the code being read names are looked up, each once, capped per run.
 *
 * Advisory and deterministic: a note, never a denial. Frontier tiers switch it
 * off in the matrix — they choose their own steps and look things up themselves.
 */
import type { HookRule } from "../core/contracts";
import type { SteerContext } from "./steering";
import { classesInCompileErrors, classpathIndex, classLikeIdentifiers, displaySignature, failingMembers, importedFqcns, publicSignatures } from "../../languages/java/classpathFacts";
import { isVerificationCommand } from "../tools/verification";
import { extractForbiddenIds } from "./doneCriteria";

const READ_TOOLS = new Set(["read_file", "read_files"]);
/** Notes per run: facts are injected once, early, and stay cheap. */
const MAX_CLASSES_PER_RUN = 14;
/** Classes per note: one failed build injects only the few its errors name. */
const MAX_CLASSES_PER_NOTE = 5;
const MAX_NOTE_CHARS = 2500;

export function classpathFactsRule(workspaceRoot: string): HookRule<SteerContext["afterTool"]> {
	const emitted = new Set<string>();
	let primed = false;
	return {
		id: "classpath.facts",
		point: "afterTool",
		order: 55,
		decide: async ({ call, ok, output, firstUserInput, unappliedDeclaration }) => {
			const wantsFromTask = !primed;
			primed = true;
			const fromRead = ok && READ_TOOLS.has(call.name) && output ? importedFqcns(output) : [];
			// After a failed build: the classes its errors name are the APIs the model guessed wrong.
			const command = String(((call.input ?? {}) as { command?: unknown }).command ?? "");
			const fromErrors = !ok && call.name === "run_command" && output && isVerificationCommand(command) ? classesInCompileErrors(output) : { fqcns: [], simple: [] };
			if (!wantsFromTask && !fromRead.length && !fromErrors.fqcns.length && !fromErrors.simple.length) return { kind: "allow" };
			if (emitted.size >= MAX_CLASSES_PER_RUN) return { kind: "allow" };
			const index = await classpathIndex(workspaceRoot);
			if (!index) return { kind: "allow" };
			// Exact fqcns from imports, plus task-named simple names that resolve to exactly one class.
			const targets = new Set<string>([...fromErrors.fqcns, ...fromRead].filter((fq) => index.classes.has(fq)));
			for (const name of fromErrors.simple) {
				// The run's own type that only lives in an edit that failed: a library class of that name is the wrong
				// answer (adv-v9: POI's Row offered for the model's own Row record).
				if (unappliedDeclaration?.(name)) continue;
				const hits = index.bySimple.get(name);
				if (hits?.length === 1) targets.add(hits[0]!);
			}
			if (wantsFromTask && firstUserInput) {
				// A class the task forbids is the thing to move away from — its signatures are not useful facts.
				const forbidden = new Set(extractForbiddenIds(firstUserInput).map((c) => c.id.replace(/\(\)$/, "").split(".").pop()!));
				for (const name of classLikeIdentifiers(firstUserInput).filter((n) => !forbidden.has(n))) {
					const hits = index.bySimple.get(name);
					if (hits?.length === 1) targets.add(hits[0]!);
				}
			}
			// Keyed by class AND the members the failure names: a new wrong guess on an already-shown class
			// needs the members nearest THAT guess (measured 2m-r5: OPCPackage facts once, in declaration
			// order, never the getPart* methods the later guesses were circling).
			const focus = fromErrors.fqcns.length || fromErrors.simple.length ? failingMembers(output ?? "") : [];
			const keyOf = (fq: string) => `${fq}#${[...focus].sort().join(",")}`;
			const fresh = [...targets].filter((fq) => !emitted.has(keyOf(fq))).slice(0, Math.min(MAX_CLASSES_PER_NOTE, MAX_CLASSES_PER_RUN - emitted.size));
			if (!fresh.length) return { kind: "allow" };
			const blocks: string[] = [];
			for (const fq of fresh) {
				emitted.add(keyOf(fq));
				const sigs = await publicSignatures(index.classpath, index.binaryNames.get(fq) ?? fq, { focus });
				if (sigs.length) blocks.push(`${fq}\n${sigs.map((s) => `  ${displaySignature(s)}`).join("\n")}`);
			}
			if (!blocks.length) return { kind: "allow" };
			let text = `Real public API from the project's classpath (read from the class files, not memory) — use these signatures exactly:\n${blocks.join("\n")}`;
			if (text.length > MAX_NOTE_CHARS) text = `${text.slice(0, MAX_NOTE_CHARS)}\n[more classes truncated]`;
			return { kind: "note", text };
		},
	};
}
