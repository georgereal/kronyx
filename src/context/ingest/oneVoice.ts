/**
 * One voice (vscode-free): in a request that ends with a Next line, Next is the only thing that tells the model what to
 * do. Notes and refused calls keep their facts and lose their orders.
 *
 * Measured over 260 recorded runs (replay-score, 2026-12-26): 71% of requests held an instruction beside Next, such as
 * "Run `mvn test` now" next to "Change the code first". A weak model follows whichever it read last, or neither.
 *
 *  - A note's orders are dropped; the sentences that state something stay.
 *  - An order that carries a computed fix (exact code or line numbers: "Send the same new_text with start_line 103 and
 *    end_line 125") is help, not a rival goal: it stays, worded as how to do that one thing ("To fix this edit: …").
 *  - "Refused by <rule>" is a gate: nothing else lands until it is met, so while it is the latest answer its order
 *    opens Next, ahead of what Next said. Any other failed call keeps what went wrong.
 *  - Notes about how to send a reply (cut off, no call made) are not a second goal: while new, their order follows Next.
 *
 * It rewrites the request, never the log, and the same note always reads the same way, so the cached prefix holds.
 */

/** Rules whose order is about the form of the reply, not about the work. */
const REPLY_FORM_RULES: ReadonlySet<string> = new Set([
	"budget.ceiling",
	"call.not-made",
	"finish.plan-owed",
	"loop.repeated-reply",
	"nudge.proceed",
	"provider.output-truncated",
	"provider.oversized-reply",
	"provider.repeated-output",
	"provider.refusal",
]);

const VERBS = "run|re-?run|fix|change|add|write|edit|read|stop|put|send|re-?send|use|call|make|create|update|continue|start|finish|give|choose|pick|try|rewrite|replace|remove|delete|move|build|test(?=\\s+(?:the|this|that|it|your)\\b)|correct|re-?issue|re-?read|revert|keep|narrow|answer|decide|state";
/** A sentence that opens with a command. `Edit 1 NOT applied`, `Build memory —` and `Change: x` open with the same
 *  words and state something. */
const ORDER = new RegExp(`^(?:(?:then|now|first|instead|please|and|or|so),?\\s+)*(?:do not|don't|never|(?:${VERBS})(?!-|\\s*(?:\\d|[:=(;.]|[—-]\\s)|\\s+(?:NOT\\b|memory\\b|results?\\b|outputs?\\b|failed\\b|passed\\b|and test\\b)))\\b`, "i");

export const isOrder = (sentence: string): boolean => ORDER.test(sentence.replace(/^[\s\-*•]+/, "").replace(/^\d+[.)]\s+/, ""));

/** An edit order with the exact code or lines in it. A command to run, or something to stop, is never one. */
const COMPUTED_FIX = /`[^`]+`|\blines?\b[^.]*\d|\d+-\d+/;
const NOT_A_FIX = /^(?:do not|don't|never|run|re-?run|build|stop|call|read|re-?read|choose|pick|decide|state)\b/i;
const howTo = (order: string, lead: string): string | undefined =>
	COMPUTED_FIX.test(order) && !NOT_A_FIX.test(order) ? `${lead}: ${order[0]!.toLowerCase()}${order.slice(1)}` : undefined;

/** The sentences of one line, each with its trailing space, so joining them gives the line back. Code and quotes are
 *  never split: `a. b` inside backticks is one token. */
function sentencesOf(line: string): string[] {
	const out: string[] = [];
	let start = 0;
	let quote = "";
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		// Quoted code holds quotes of its own (`"m = X.class.getMethod("main", String[].class);".`). A quote opens after a
		// space or bracket and closes before a space or punctuation; counted in pairs, the note's own next sentence read as
		// quoted, and "Do not change the formatter …" stayed beside Next in 64 recorded requests, "do not flip …" in 32.
		if (quote) {
			if (c === quote && (c === "`" || i + 1 === line.length || /[\s.,;:!?)\]]/.test(line[i + 1]!))) quote = "";
			continue;
		}
		if ((c === "`" || (c === '"' && (i === 0 || /[\s([]/.test(line[i - 1]!)))) && line.indexOf(c, i + 1) > 0) {
			quote = c;
			continue;
		}
		if (/[.!?;]/.test(c) && (i + 1 === line.length || /\s/.test(line[i + 1]!))) {
			let end = i + 1;
			while (end < line.length && /\s/.test(line[end]!)) end++;
			out.push(line.slice(start, end));
			start = end;
			i = end - 1;
		}
	}
	if (start < line.length) out.push(line.slice(start));
	return out;
}

/** Where a statement turns into an order: its last colon outside code and quotes, when a plain order follows. One that
 *  carries a computed fix stays whole. -1 when there is none. */
function orderAfterColon(sentence: string): number {
	const plain = sentence.replace(/`[^`]*`|"[^"]*"/g, (q) => "x".repeat(q.length));
	const at = plain.lastIndexOf(": ");
	const rest = sentence.slice(at + 2);
	return at > 0 && isOrder(rest) && !COMPUTED_FIX.test(rest) ? at : -1;
}

/** Where quoted file text or program output begins: nothing past it is the harness speaking. */
const QUOTED_FROM = /^(?:Current content of |<<<|Working-files copy|\[original command output follows\]|--- )/;

/** A numbered file line, the `⋮` between two ranges, or a line of build output: quoted on its own. The harness goes on
 *  speaking after it ("Fix all 3 errors in one edit call" closed 365 recorded build notes, unseen, because the first
 *  `[ERROR]` was read as the end of its words). */
const QUOTED_LINE = /^\s*(?:>?\s*\d+\| ?|⋮|\[(?:ERROR|WARNING|INFO)\])/;

/** `text` split into what it states and what it orders. An order `keep` rewords stays among the facts. */
export function splitOrders(text: string, keep?: (order: string) => string | undefined): { facts: string; orders: string[] } {
	const lines = text.split("\n");
	const cut = lines.findIndex((l) => QUOTED_FROM.test(l));
	const own = cut < 0 ? lines : lines.slice(0, cut);
	const orders: string[] = [];
	// A fence quotes up to its closing one, not to the end of the message: a note after a web excerpt with a code block kept
	// its orders ("do not flip the code back and forth", csv-nemotron-r41).
	const fences = own.filter((l) => /^\s*```/.test(l)).length;
	let fenced = 0;
	const kept = own.flatMap((line) => {
		if (/^\s*```/.test(line)) { fenced++; return [line]; }
		if (fenced % 2 === 1 || (fences % 2 === 1 && fenced === fences)) return [line];
		if (!line.trim() || QUOTED_LINE.test(line)) return [line];
		const facts = sentencesOf(line).flatMap((s) => {
			if (!isOrder(s)) {
				// "r4 has no check with --sort: add a run check that passes it." states, then orders.
				const at = orderAfterColon(s);
				// "…returns no data: add a step that says how the code gets them: capture System.out …" is a plan order around
				// a way to do it; the way stays (402 of the 430 instructions left beside Next after one voice, 260 logs).
				if (at < 0) return [s.replace(/: add a step that says how the code gets them: /, ". The code gets them this way: ")];
				orders.push(s.slice(at + 1).trim());
				return [`${s.slice(0, at)}.${/\s$/.test(s) ? " " : ""}`];
			}
			const kept = keep?.(s.trim());
			if (kept) return [`${kept}${/\s$/.test(s) ? " " : ""}`];
			orders.push(s.trim());
			return [];
		}).join("").trimEnd();
		return facts.trim() && !/^[\s\-*•\d.)\][]*$/.test(facts) ? [facts] : [];
	});
	return { facts: [...kept, ...(cut < 0 ? [] : lines.slice(cut))].join("\n").replace(/\n{3,}/g, "\n\n").trim(), orders };
}

interface Voiced { kind: string; text?: string; rule?: string; seq?: number; ok?: boolean; output?: string }

/** Standing state: it lists facts, and quotes the task, the plan and the compiler in their own words. */
const STANDING = /^(?:Task board|Current state|Execution state|Signatures in|Working files|Recap of|Build memory|\[earlier |Next\b)/;
const EDITS = /^(?:edit_file|replace_lines|undo_edit|write_file|insert_lines|append_file|file_editor|apply_patch)$/;

/** The request for a plan as plain text, and what to put right in one. */
export const isPlanForm = (m: { rule?: string; text?: string }): boolean => m.rule === "plan.returned" || (m.rule === "plan.first" && !!m.text?.includes("\nTASK 1:"));

/** The messages with one voice, and the Next line that speaks for them. With no Next line nothing changes: the notes
 *  are then the only guidance there is. */
export function oneVoice<M extends object>(messages: readonly M[], next: string | undefined): { messages: M[]; next: string | undefined } {
	if (!next) return { messages: [...messages], next };
	const view = messages as ReadonlyArray<M & Voiced & { name?: string }>;
	const answered = view.map((m) => m.kind).lastIndexOf("assistant");
	const gate: string[] = [];
	const form: string[] = [];
	const out = view.flatMap((m, i): M[] => {
		// The form of a plan, which Next points to ("in the form shown above"): "TASK 2: Read a .gz file" is a line of it, not
		// an order of the harness.
		if (m.kind === "system" && m.text && isPlanForm(m)) return [m];
		if (m.kind === "system" && m.text && !STANDING.test(m.text)) {
			const { facts, orders } = splitOrders(m.text, (o) => howTo(o, "To fix it"));
			if (facts === m.text.trim()) return [m];
			if (i > answered && m.rule && REPLY_FORM_RULES.has(m.rule)) form.push(...orders);
			return facts ? [{ ...m, text: facts }] : [];
		}
		if (m.kind === "tool" && m.ok === false && m.output) {
			const refusedByGate = m.output.startsWith("Refused by ");
			// A program's own failing output is not the harness speaking; only its refusals and edit errors are.
			if (!refusedByGate && !/^(?:Blocked:|Refused:|Not re-run|It ran again, with)/.test(m.output) && !EDITS.test(m.name ?? "")) return [m];
			const { facts, orders } = splitOrders(m.output, (o) => howTo(o, refusedByGate ? "To get past this" : "To fix this edit"));
			if (facts === m.output.trim()) return [m];
			if (i > answered && refusedByGate) gate.push(...orders);
			return [{ ...m, output: facts || "The call was refused." }];
		}
		return [m];
	});
	const lead = gate.length ? `Next: your last call was refused. First: ${[...new Set(gate)].join(" ")} What the work needs: ${next.replace(/^Next:\s*/, "")}` : next;
	// Asked for a reply without a call, how to send a call is not said ("make the call that Next names", tiers-r7 T30).
	const noCall = /^Next: the work is done\b/.test(next);
	return { messages: out, next: form.length && !noCall ? `${lead}\nHow to send it: ${[...new Set(form)].join(" ")}` : lead };
}
