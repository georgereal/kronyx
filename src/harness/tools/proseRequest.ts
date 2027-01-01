/**
 * The requirements of a request written in plain sentences (vscode-free). Most requests are: "paginate loses the last
 * page, fix it", "Add a --json option and print errors on stderr". Without a numbered list the harness read none, and so
 * worked without a task at a time, without checks per requirement and without a comparison at the end.
 *
 * The words stay the user's: a sentence is only put with the one it belongs to, never reworded and never left out. A
 * sentence that asks for a change starts a requirement. What describes the problem, limits the change or says how to make
 * it goes with it, because a model that works on one requirement has to see that beside it.
 */
import { asksForTests } from "./requirementCheck";

const VERBS = "add|fix|implement|support|improve|change|update|modify|refactor|write|create|remove|delete|drop|wire|integrate|enable|disable|rework|extend|introduce|patch|make|let|allow|handle|parse|print|return|convert|rename|move|split|merge|replace|correct|sort|validate|skip|reject|stop|start|expose|export|store|save|load|read|cache|log|migrate|upgrade|bump|speed|reduce|limit|restrict|protect|show|hide|accept|ignore|prevent|resolve|repair|clean|simplify|extract|turn|put|set|give|teach|find|rewrite|redesign|optimi[sz]e|normali[sz]e|round|format|hook|connect|build|swap|switch|adjust|include|exclude|report|throw|raise|escape|trim|group|filter|count|pass|send|render|register|combine|generate|calculate|compute|apply|catch|check|debug|tidy|unify|deduplicate|paginate|localize|translate";
const POLITE = "(?:(?:please|also|then|next|finally|first|second|third|and|now|additionally|so|ok|okay|hi|hey|hello|just|(?:can|could|would|will) you(?: please)?|(?:i|we) (?:want|need|would like|'d like)(?: you)? to|let's|you (?:should|need to|must))[,:]?\\s+)*";
/** "Add …", "Please fix …", "Can you make …", "I want you to change …". Not "show me", "give me": those ask for an answer. */
const ASKS = new RegExp(`^${POLITE}(?:${VERBS})\\b(?!\\s+(?:me|us)\\b)`, "i");
const WANTS = /^(?:(?:also|and|then)[,]?\s+)?(?:i|we) (?:want|need|would like|'d like)\s+(?!to know|to understand)|^(?:[\w ]{2,20},\s+)?(?:but|also)[,]?\s+(?:can|could) (?!you (?:explain|tell|show))/i;
/** "The report should …", "It must …", "Rows without a size need to …", "There has to be …". */
const RULE = /\b(?:should|shall|must|(?:need|has|have|needs)\s+to(?:\s+be)?|(?:is|are) (?:to|supposed to) be|no longer)\b/i;
/** Points at what was said before: "Fix it", "Find the cause and fix it", "Please correct that". */
const BACK = new RegExp(`^${POLITE}(?:find (?:and (?:fix|correct|repair)|(?:the|its|their) (?:causes?|reasons?|bugs?|problems?))\\b|(?:${VERBS})\\s+(?:it|this|that|these|those|them|both|all of (?:it|them|this)|(?:the|this|that) (?:bug|problem|issue|error|cause|fault)s?)\\s*(?:[.!?;,]|$|(?:and|so|please|too|as well|now|first|properly)\\b))`, "i");
/** How the change is to be made, or what it has to leave alone. */
const LIMITS = new RegExp(`^${POLITE}(?:keep|preserve|retain|maintain|leave|use|follow|avoid|ensure|make sure|be sure|be careful|mind|remember|note|do not|don't|never|without|everything else|all other|the rest)\\b`, "i");
const KEEPS = /\b(?:stays?|remains?|unchanged|untouched|as (?:it is|they are|before|today))\b/i;
/** Goes on about the sentence before it. */
const ON = /^(?:it|its|they|their|this|that|these|those|there|for example|e\.g\.|such as|otherwise|here|in that case|the same|if not|both|each)\b/i;
/** A fault told as a fact: "The login page crashes when the name is empty", "Totals are wrong". */
const FAULT = /\b(?:wrong(?:ly)?|incorrect(?:ly)?|broken|breaks?|(?:reports?|reported|complains?|complained|complaining) (?:that|about)|bugs?|crash(?:es|ed|ing)?|fail(?:s|ed|ing)?|hangs?|stuck|los(?:es|t|ing)|missing|duplicated?|twice|leaks?|slow|\w*errors?|\w*exceptions?|can't|won't|not work(?:ing)?|(?:does|do|is|are|can|could|will)(?:n't| not)|cannot|never|instead of|too (?:many|few|long|short|large|small|early|late))\b/i;
const HEADLINE = new RegExp(`^${POLITE}(?:improve|extend|enhance|change|update|rework|clean|modify)\\b[^\`\\d:]*$`, "i");
/** Words two sentences share, by their first letters: "streamed" and "streaming" are one. */
const stems = (s: string): Set<string> => new Set((s.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !/^(?:with|that|this|from|have|must|should|into|than|them|they|when|existing|keep|same|each|every|also|instead)$/.test(w)).map((w) => w.slice(0, 5)));
const QUESTION = /^(?:why|how|what|where|which|who|when|is|are|does|do|did|has|have|explain|describe|tell|review|analy[sz]e|summari[sz]e|compare|investigate|look into|explore|run|execute|launch|start the)\b/i;

/** Sentences, code marks and quotes kept whole; a new line that starts a new thought ends one too. */
export function sentencesOf(text: string): { text: string; paragraph: number }[] {
	return text.split(/\n\s*\n/).flatMap((p, paragraph) => {
		const held: string[] = [];
		const keep = p.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"/g, (m) => `\u0001${held.push(m) - 1}\u0002`).replace(/\b(?:e\.g|i\.e|etc|vs|approx)\.(?=\s)/gi, (m) => m.replace(/\./g, "\u0003"));
		return keep.replace(/([^.!?:;,\n])\n(?=\s*[A-Z\u0001])/g, "$1.\n").replace(/\s+/g, " ").split(/(?<=[.!?][)\u0002]?)\s+(?=[(A-Z\d\u0001]|[a-z]\w*(?:\(|\s))/)
			.map((s) => ({ text: s.replace(/\u0001(\d+)\u0002/g, (_, i: string) => held[Number(i)]!).replace(/\u0003/g, ".").trim(), paragraph })).filter((s) => /\w/.test(s.text));
	});
}

/** "Add a login page, and fix the footer" asks for two things. Only where the second has an object of its own. */
function askedTwice(sentence: string): string[] {
	if (!ASKS.test(sentence)) return [sentence];
	const out: string[] = [];
	let rest = sentence;
	for (;;) {
		const at = [...rest.replace(/`[^`]*`|"[^"]*"|\([^)]*\)/g, (m) => "x".repeat(m.length)).matchAll(/(?:;|,?\s+and(?: then| also)?|,\s*then|\.\s+Then)\s+/gi)]
			.find((m) => { const next = rest.slice(m.index! + m[0].length); return ASKS.test(next) && !BACK.test(next) && !asksForTests(next) && !LIMITS.test(next) && next.split(/\s+/).length >= 3 && rest.slice(0, m.index).split(/\s+/).length >= 3; });
		if (!at) return [...out, rest];
		out.push(rest.slice(0, at.index).trim());
		rest = rest.slice(at.index! + at[0].length).trim();
	}
}

/** "Fix the rounding and add a test for it": the test is a requirement of its own, the way it is in a list. */
function testsApart(sentence: string): string[] {
	if (!asksForTests(sentence)) return [sentence];
	const at = /(?:,|;)?\s+and\s+(?:also\s+|then\s+)?(?=(?:add|write|create|update|extend)\b)|[,;]\s+(?=(?:add|write|create|update|extend)\b)/gi;
	for (const m of sentence.matchAll(at)) {
		const head = sentence.slice(0, m.index).trim();
		const tail = sentence.slice(m.index! + m[0].length).trim();
		if (asksForTests(tail) && !asksForTests(head) && head) return [head, tail];
	}
	return [sentence];
}

const BUILD_ONLY = new RegExp(`^${POLITE}(?:make|get|fix|repair|let|bring|unbreak)\\s+(?:(?:the|our|my|this|all|all the)\\s+)?(?:(?:broken|failing|red|whole|entire|project's|unit|existing)\\s+)*(?:build|tests?|test suite|suite|compilation|ci|pipeline|project|code)(?:\\s+(?:to\\s+)?(?:pass|green|compile|build|succeed|work|run|back))*(?:\\s+(?:again|please|now|cleanly))*\\s*[.!]?$`, "i");
/** "Make the build pass.", "Fix the failing tests": the build or the tests show it, whatever had to change, or nothing. */
export const asksOnlyForBuild = (text: string): boolean => BUILD_ONLY.test(text.trim());

/** What a request without a list asks for, one text for each requirement, its tests last. Empty for a question, a word of
 *  agreement, or a request to run or explain something. */
export function proseRequirements(text: string, namesCheck: (sentence: string) => boolean = () => false): string[] {
	interface Group { said: string[]; asks: boolean; tail: string[]; paragraph: number; headline?: boolean }
	const groups: Group[] = [];
	const tests: string[] = [];
	/** "`mvn test` passes": shown by the build, and by nothing else. */
	const builds: string[] = [];
	let limited = false;
	let open: Group | undefined;
	const begin = (paragraph: number): Group => { const g: Group = { said: [], asks: false, tail: [], paragraph }; groups.push(g); return (open = g); };
	const parts = sentencesOf(text).flatMap((s) => testsApart(s.text).flatMap((t) => askedTwice(t)).map((t) => ({ text: t, paragraph: s.paragraph })));
	for (const { text: s, paragraph } of parts) {
		if (asksForTests(s)) { tests.push(s); continue; }
		const back = BACK.test(s);
		const asks = !back && !LIMITS.test(s) && (ASKS.test(s) || WANTS.test(s));
		const limits = !back && !asks && (LIMITS.test(s) || KEEPS.test(s));
		if (!back && !asks && namesCheck(s) && /\b(?:pass(?:es)?|succeeds?|green|works?|clean)\b/i.test(s)) { builds.push(s); continue; }
		if (LIMITS.test(s)) limited = true;
		if (back) {
			// "Add X. Totals are wrong. Fix that." — the fault told last is what "that" means.
			if (open?.asks && open.tail.some((t) => FAULT.test(t))) {
				const told: string[] = open.tail;
				open.said = open.said.filter((x) => !told.includes(x));
				begin(paragraph).said.push(...told);
			}
			const g: Group = open ?? begin(paragraph);
			g.said.push(s); g.asks = true; g.tail = [];
		} else if (asks) {
			const g: Group = open && (!open.asks || open.headline) ? open : begin(paragraph);
			g.headline = !g.asks && !g.said.length && HEADLINE.test(s) && s.split(/\s+/).length <= 12;
			g.said.push(s); g.asks = true; g.tail = [];
		} else if (limits || ON.test(s)) {
			// "Use the streaming API" may be about an earlier point than the last one: the one it shares most words with.
			const own = stems(s);
			const near = (g: Group) => [...stems(g.said.join(" "))].filter((w) => own.has(w)).length;
			const g: Group = limits && !ON.test(s) && open?.asks ? groups.filter((x) => x.asks).reduce((best, x) => (near(x) > near(best) ? x : best), open) : open ?? begin(paragraph);
			g.said.push(s); g.headline = false;
			if (!g.asks && RULE.test(s) && !limits && !/\?$/.test(s)) { g.asks = true; g.tail = []; }
		} else if (RULE.test(s) && !/\?$/.test(s) && !QUESTION.test(s)) {
			const g: Group = open && !open.asks ? open : begin(paragraph);
			g.said.push(s); g.asks = true; g.tail = [];
		} else {
			const g: Group = open && !(open.asks && open.paragraph !== paragraph) ? open : begin(paragraph);
			g.said.push(s); g.tail.push(s);
		}
	}
	const asked = groups.some((g) => g.asks);
	const last = [...(builds.length ? [builds.join(" ")] : []), ...(tests.length ? [tests.join(" ")] : [])];
	// Nothing is asked for in so many words, but a fault is told: "The login page crashes when the name is empty."
	if (!asked) {
		const told = groups.flatMap((g) => g.said);
		if (!told.length) return last.length ? [last.join(" ")] : [];
		const fault = told.some((s) => FAULT.test(s) && !/\?$/.test(s) && !QUESTION.test(s)) && !QUESTION.test(told[0]!);
		return fault || (limited && !QUESTION.test(told[0]!)) ? [told.join(" "), ...last] : tests.length ? last : [];
	}
	// Told beside, and asking for nothing: it goes with the next requirement, or the one before.
	const out: string[] = [];
	let before: string[] = [];
	for (const g of groups) {
		// A fault told in a paragraph of its own, after something else was asked for, is one more thing to put right.
		const own = !g.asks && out.length > 0 && g.said.some((s) => FAULT.test(s) && !/\?$/.test(s));
		if (!g.asks && !own) { before.push(...g.said); continue; }
		out.push([...before, ...g.said].join(" "));
		before = [];
	}
	if (before.length) out[out.length - 1] = [out.at(-1)!, ...before].join(" ");
	return [...out, ...last];
}
