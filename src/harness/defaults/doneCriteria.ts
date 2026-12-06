/**
 * Done-criteria steering (vscode-free, in builtinRules — every model). A task
 * request often carries a *subtractive* requirement the green build can't
 * prove: "the read path no longer constructs a full XSSFWorkbook". The model
 * sees compile+test green and stops polishing — while the forbidden symbol is
 * still sitting in the production path. This rule extracts those forbidden
 * identifiers from the run's first user input and, after every passing
 * non-masked verification, probes the production tree for them. A hit gets a
 * note naming the criterion verbatim and the files still holding the symbol —
 * the green build is the fact, the probe is the rest of it.
 *
 * Probe-absent or criteria-absent stays silent — no scan, no note.
 */

import type { ToolCall } from "../core/contracts";
import type { HookRule } from "../core/contracts/ports";
import type { ReferenceProbe } from "../core/policies/references";
import type { RegisteredRule, SteerContext } from "./steering";
import { WRITE_ISH } from "../core/taskLedger";
import { isProductionPath, sourceExtFamily } from "../tools/finishGates";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";

const SHELL_TOOLS = new Set(["run_command", "start_process"]);
const MAX_NOTES = 3;
/** Default extension sweep when the run wrote nothing probe-scoped yet. */
const ALL_SOURCE_EXTS = [
	"java", "kt", "scala", "ts", "tsx", "js", "jsx", "mjs", "cjs",
	"py", "go", "rs", "cs", "cpp", "cc", "c", "h", "swift", "rb", "php",
];

/** A code-looking token: backticked, CamelCase with ≥2 capitals, or carrying a
 *  `.`/`()` — the shape of a class, function or qualified name, so plain words
 *  ("workbook", "memory") never become forbidden identifiers. */
const codeIdentifier = (token: string): string | undefined => {
	const t = token.replace(/[`"'.,;:!?]+$/g, "").replace(/^[`"']+/, "");
	if (!/^[A-Za-z_][\w.]*(\(\))?$/.test(t)) return undefined;
	if (t.includes(".") || t.endsWith("()")) return t;
	if ((t.match(/[A-Z]/g) ?? []).length >= 2) return t;
	return undefined;
};

const FORBIDDEN_PATTERNS: RegExp[] = [
	/no longer\s+(?:constructs?|creates?|uses?|calls?|loads?|instantiates?|builds?)\s+(?:a\s+|an\s+|the\s+)?(?:full\s+|whole\s+|entire\s+)?([`"\w.()]+)/gi,
	/(?:must not|should not|never|without)\s+(?:use|using|call|calling|construct|constructing|instantiate|instantiating|create|creating|load|loading)\s+(?:a\s+|an\s+|the\s+)?([`"\w.()]+)/gi,
	/instead\s+of\s+(?:constructing|using|calling|creating|loading|instantiating)\s+(?:a\s+|an\s+|the\s+)?(?:full\s+|whole\s+|entire\s+)?([`"\w.()]+)/gi,
];

export interface ForbiddenCriterion {
	id: string;
	phrase: string;
}

/** Forbidden code identifiers in the request text, with the matched sentence
 *  fragment (≤160 chars) so the note quotes the requirement verbatim. */
export function extractForbiddenIds(text: string): ForbiddenCriterion[] {
	const out = new Map<string, ForbiddenCriterion>();
	for (const re of FORBIDDEN_PATTERNS) {
		for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
			const id = codeIdentifier(m[1]!);
			if (!id || out.has(id)) continue;
			out.set(id, { id, phrase: m[0].slice(0, 160) });
		}
	}
	return [...out.values()];
}

const shellCommandOf = (call: ToolCall): string => String(((call.input ?? {}) as { command?: unknown }).command ?? "");
const extOf = (p: string): string | undefined => {
	const name = p.replace(/\\/g, "/").split("/").pop() ?? "";
	return name.includes(".") ? name.split(".").pop()!.toLowerCase() : undefined;
};

export function doneCriteriaRules(opts: { referenceProbe?: ReferenceProbe } = {}): RegisteredRule[] {
	const probe = opts.referenceProbe;
	let notes = 0;
	/** Extensions of files written this run — the probe scans the family the
	 *  work lives in; nothing written yet scans the full source set. */
	const written = new Set<string>();
	let forbidden: ForbiddenCriterion[] | undefined;
	const rule: HookRule<SteerContext["afterTool"]> = {
		id: "implementation.done-criteria",
		point: "afterTool",
		order: 40,
		decide: async ({ call, ok, output, firstUserInput }) => {
			if (!ok || output?.startsWith("Refused by ")) return { kind: "allow" };
			if (WRITE_ISH.has(call.name)) {
				const input = (call.input ?? {}) as { path?: unknown };
				if (typeof input.path === "string") {
					const ext = extOf(input.path);
					if (ext) for (const e of sourceExtFamily(`x.${ext}`)) written.add(e);
				}
			}
			if (!probe || notes >= MAX_NOTES) return { kind: "allow" };
			const command = shellCommandOf(call);
			if (!SHELL_TOOLS.has(call.name) || !isVerificationCommand(command) || verificationExitCanBeMasked(command))
				return { kind: "allow" };
			forbidden ??= extractForbiddenIds(firstUserInput ?? "");
			if (!forbidden.length) return { kind: "allow" };
			const extensions = written.size ? [...written] : ALL_SOURCE_EXTS;
			for (const f of forbidden) {
				const symbol = f.id.replace(/\(\)$/, "").split(".").pop() ?? f.id;
				let hits: string[] | undefined;
				try {
					hits = await probe.referencedBy(symbol, { exclude: [], extensions });
				} catch {
					continue;
				}
				const production = (hits ?? []).filter((r) => isProductionPath(r));
				if (production.length) {
					notes++;
					return {
						kind: "note",
						text: `The build is green, but the request's done-criterion is not met yet: "${f.phrase}" — ${f.id} still appears in ${production.slice(0, 3).join(", ")}. The next write should remove it from the production path.`,
					};
				}
			}
			return { kind: "allow" };
		},
	};
	return [{ point: "afterTool", rule: rule as HookRule<unknown> }];
}
