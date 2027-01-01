/**
 * Research provider (vscode-free). The positive-guidance ladder's rung 3:
 * when repeated same-signature failures prove the model's parametric memory
 * wrong, the harness researches the answer ITSELF rather than asking the model
 * to — the models that most need research are the worst at formulating queries.
 *
 * Resolution order is deliberate: local truth (classpath/language-server
 * facts, handled upstream by the symbol probe) is free and exact; web research
 * is approximate and costs latency; the user is the final oracle (handled
 * downstream — research exhaustion pauses with a specific question). Results
 * are distilled excerpts, never page dumps: in stateless replay every injected
 * byte is re-paid on every later turn.
 */

import { duckduckgoSearch, fetchPage, type SearchHit } from "../../../tools/fetchTools";
import { relevanceScore, stackExchangeResearch } from "../../../tools/stackExchange";

export interface ResearchQuery {
	/** What is being researched — the API, type, or error subject (e.g. "org.apache.poi.xssf.eventusermodel.XSSFReader"). */
	subject: string;
	/** What the model is trying to accomplish — shapes the query and the distillation. */
	goal: string;
	/** The failing evidence — error lines, unresolved symbols. */
	evidence: string;
	/** Query language/ecosystem hint for search terms ("java", "typescript"). */
	language?: string;
	/** Explicit search queries — when the caller knows better than subject-tail extraction. */
	searchTerms?: readonly string[];
	/** Identifiers the answer must NOT teach (a construct the task forbids): excluded from
	 *  keyword matching, and distilled lines naming them are dropped. */
	avoid?: readonly string[];
}

export interface ResearchResult {
	/** Distilled, model-ready facts — bounded length, no filler. */
	facts: string;
	source: "web" | "none";
	citations: string[];
}

export interface ResearchProvider {
	research(query: ResearchQuery): Promise<ResearchResult | undefined>;
}

/** Whether a text is about writing where the task reads, or the other way round. A search for reading large files found the
 *  library's writing classes, and three turns went on them (nemotron excel-focus-r3). A task that says both, or neither, takes
 *  either. */
export function wrongDirection(task: string, facts: string): boolean {
	const words = (s: string) => (s.match(/[A-Za-z]+/g) ?? []).flatMap((w) => w.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)).map((w) => w.toLowerCase());
	const count = (s: string, of: RegExp) => words(s).filter((w) => of.test(w)).length;
	const reads = /^(?:read|reads|reader|reading|pars(?:e|es|ed|er|ing)|load|loads|loading|import|imports|importing|deserializ\w+)$/;
	const writes = /^(?:writ(?:e|es|er|ing|ten)|sav(?:e|es|ing)|export|exports|exporting|generat(?:e|es|ing)|serializ\w+)$/;
	// `import` and `export` are also words of code.
	const code = (s: string) => s.replace(/^\s*(?:import|export|from)\b.*$/gm, "");
	const r = count(task, reads), w = count(task, writes);
	const fr = count(code(facts), reads), fw = count(code(facts), writes);
	if (r && !w) return fw >= 2 && fw > 2 * fr;
	if (w && !r) return fr >= 2 && fr > 2 * fw;
	return false;
}

const FACTS_CAP = 1800;
const PAGE_CAP = 12_000;

/** Keywords worth matching in page text — identifiers beat prose words. */
function keywordsOf(query: ResearchQuery): string[] {
	const idents = (query.subject + " " + query.evidence)
		.split(/[^\w$.-]+/)
		.filter((w) => /[A-Z]/.test(w) || w.includes("."))
		.map((w) => w.replace(/^.*\./, ""))
		.filter((w) => w.length > 3);
	return [...new Set(idents)].slice(0, 8);
}

/** Extract the page regions that mention the subject identifiers — the
 *  distilled answer, not the page. Falls back to the head when nothing matches
 *  (a landing page's opening usually names the API). */
function distill(text: string, query: ResearchQuery): string {
	const avoid = (query.avoid ?? []).filter(Boolean);
	const keys = keywordsOf(query).filter((k) => !avoid.includes(k));
	// Only lines that USE the forbidden construct are dropped — a line explaining why not to use it is useful.
	const teachesAvoided = (line: string): boolean => avoid.some((a) => new RegExp(`\\bnew\\s+${a}\\b|\\b${a}\\s+\\w+\\s*=`).test(line));
	const lines = text.split("\n");
	const hits: string[] = [];
	let budget = FACTS_CAP;
	for (let i = 0; i < lines.length && budget > 0; i++) {
		const line = lines[i];
		if (!line.trim() || line.trim().length < 8) continue;
		if (!keys.some((k) => line.includes(k))) continue;
		if (teachesAvoided(line)) continue;
		// include the following line — signatures and examples span pairs
		const next = lines[i + 1];
		const region = line + (next?.trim() && !teachesAvoided(next) ? `\n${next}` : "");
		if (region.length > budget) break;
		hits.push(region);
		budget -= region.length;
		if (hits.length >= 14) break;
	}
	// No matching lines: fall back to the page head — unless that head teaches what the caller must avoid.
	const head = text.slice(0, Math.min(FACTS_CAP, text.length));
	const picked = hits.length ? hits.join("\n") : head.split("\n").some(teachesAvoided) ? "" : head;
	return picked.slice(0, FACTS_CAP);
}

function buildSearchTerms(query: ResearchQuery): string[] {
	if (query.searchTerms?.length) return query.searchTerms.slice(0, 2).map((t) => t.trim()).filter(Boolean);
	const subjectTail = query.subject.replace(/^.*\./, "");
	const lang = query.language ? `${query.language} ` : "";
	const terms = [`${lang}${subjectTail} API`];
	if (query.subject.includes(".")) terms.unshift(`${lang}${query.subject}`);
	const symEvidence = query.evidence.split("\n").find((l) => /cannot find symbol|does not exist|unresolved|no member/i.test(l));
	if (symEvidence) terms.push(`${lang}${subjectTail} ${symEvidence.trim().slice(0, 80)}`);
	return terms.slice(0, 2);
}

/** DuckDuckGo-keyless default — no configuration required, best-effort.
 *  Bounded hard: two searches max, one page fetch each, total output capped. */
export function createWebResearchProvider(opts: { allowHosts?: readonly string[]; maxMs?: number } = {}): ResearchProvider {
	const maxMs = opts.maxMs ?? 25_000;
	return {
		async research(query) {
			// Stack Exchange first: an API built for automated access that answers coding questions with
			// code. Scraped search pages block this harness after a burst; they are the fallback.
			// The goal carries the task, which names the library even when the error line does not (tag inference).
			// One answer: the best-ranked one is the signal, the runner-up was measured as noise, and injected
			// text is re-paid on every later turn.
			const se = await stackExchangeResearch(buildSearchTerms(query), query.avoid ?? [], 1, `${query.goal} ${query.subject}`).catch(() => "stack exchange failed");
			if (typeof se !== "string" && se.facts && !wrongDirection(query.goal, se.facts)) return { facts: se.facts.slice(0, FACTS_CAP * 2), source: "web", citations: se.citations };
			const deadline = Date.now() + maxMs;
			const citations: string[] = [];
			const sections: string[] = [];
			const failed = new Set<string>();
			for (const terms of buildSearchTerms(query)) {
				if (Date.now() > deadline) break;
				const hits = await duckduckgoSearch(terms, 3).catch(() => "search failed");
				if (typeof hits === "string" || !hits.length) continue;
				// Preferred hosts first, then the rest — and fall through to the next hit when a page
				// is blocked or empty (measured 2026-12-16: Stack Overflow returns 403 to the fetcher and
				// the old single-pick gave up on a search whose second hit was the exact answer).
				const preferred = (h: SearchHit) => /docs|api|reference|javadoc|github|oracle|apache|learn|dev/i.test(h.url);
				const ordered = [...hits.filter(preferred), ...hits.filter((h: SearchHit) => !preferred(h))];
				for (const hit of ordered) {
					if (Date.now() > deadline || sections.length >= 2) break;
					if (citations.includes(hit.url) || failed.has(hit.url)) continue;
					let url: URL;
					try {
						url = new URL(hit.url);
					} catch {
						continue;
					}
					const page = await fetchPage(url, [...(opts.allowHosts ?? [])]).catch(() => undefined);
					const distilled = page && !page.error && page.text ? distill(page.text.slice(0, PAGE_CAP * 2), query) : "";
					// Same weighted relevance bar as Stack Exchange answers (measured 2026-12-16: a Salesforce
					// blog on Apex formulas was injected for an Apache POI streaming question).
					const rel = relevanceScore([query.subject, ...(query.searchTerms ?? [])].join(" "), `${hit.title} ${distilled}`, query.avoid ?? []);
					if (distilled.trim().length < 60 || rel.score < rel.need || wrongDirection(query.goal, `${hit.title} ${distilled}`)) {
						failed.add(hit.url);
						continue;
					}
					citations.push(hit.url);
					sections.push(`From ${hit.title || hit.url}:\n${distilled}`);
					break;
				}
				if (sections.length >= 2) break;
			}
			if (!sections.length) return { facts: "", source: "none", citations: [] };
			return {
				facts: sections.join("\n\n").slice(0, FACTS_CAP * 2),
				source: "web",
				citations,
			};
		},
	};
}
