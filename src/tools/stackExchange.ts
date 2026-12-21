/**
 * Stack Exchange research source (vscode-free). The public API is built for automated access
 * (keyless: ~300 requests/day per IP) and answers coding questions with code — unlike scraped
 * search pages, which block automation after a burst (measured 2026-12-16 from this harness's IP:
 * DuckDuckGo html → bot challenge, DuckDuckGo via a real browser → 1 success then 0/10, Brave →
 * HTTP 429, Mojeek → 403; Stack Exchange → 7/10 with no blocking). Stack Overflow pages
 * themselves refuse our fetcher (403), so answer bodies come from the API, not the page.
 */

const API = "https://api.stackexchange.com/2.3";
const TIMEOUT_MS = 12_000;
const ANSWER_CAP = 1400;

export interface SEQuestion {
	id: number;
	title: string;
	score: number;
	url: string;
	/** The planned query and avoided constructs — answers are scored against them for relevance. */
	query?: string;
	avoid?: readonly string[];
}
export interface SEAnswer {
	answerId: number;
	questionId: number;
	questionTitle: string;
	score: number;
	accepted: boolean;
	body: string;
	url: string;
}

/** Process-wide API state: the API asks clients to honour `backoff` and stop near quota. */
const state = { backoffUntil: 0, quotaRemaining: Number.POSITIVE_INFINITY };
export const stackExchangeState = state;

export function decodeHtml(s: string): string {
	return s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&#x27;|&apos;/g, "'")
		.replace(/&nbsp;/g, " ")
		.replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
		.replace(/&amp;/g, "&");
}

async function call(path: string): Promise<{ items?: unknown[]; error?: string }> {
	if (Date.now() < state.backoffUntil) return { error: "stack exchange asked clients to back off" };
	if (state.quotaRemaining < 10) return { error: "stack exchange daily quota nearly used" };
	try {
		const r = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
		const j = (await r.json()) as { items?: unknown[]; backoff?: number; quota_remaining?: number; error_message?: string };
		if (typeof j.backoff === "number") state.backoffUntil = Date.now() + j.backoff * 1000;
		if (typeof j.quota_remaining === "number") state.quotaRemaining = j.quota_remaining;
		if (!r.ok || j.error_message) return { error: `stack exchange ${r.status}: ${j.error_message ?? "error"}` };
		return { items: j.items ?? [] };
	} catch (e) {
		return { error: `stack exchange request failed — ${e instanceof Error ? e.message : String(e)}` };
	}
}

const STOP = new Set("a an as the and or for of to in on with without using use how java example examples api apis true false large file files value values way best get set new is it this that".split(" "));
const TAGS: [RegExp, string][] = [
	[/\bpoi\b|xssf|sxssf|hssf/i, "apache-poi"],
	[/\bmaven\b|\bmvn\b|pom\.xml/i, "maven"],
	[/\bgradle\b/i, "gradle"],
	[/junit/i, "junit"],
	[/\bspring\b/i, "spring"],
	[/\breact\b/i, "reactjs"],
	[/\bpandas\b/i, "pandas"],
];
const TAG_WORDS = new Set(["apache", "poi", "maven", "mvn", "junit", "gradle", "spring", "react", "pandas"]);
const stemWord = (w: string): string => w.toLowerCase().replace(/(ing|ers|er|es|s)$/, "");
/** Words of a text, class names split on camel case (XSSFReader → xssf, read; SXSSF stays sxssf), stemmed. */
export function tokens(text: string): string[] {
	return (text.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []).flatMap((w) => w.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)).map(stemWord).filter((t) => t.length > 2);
}
const queryTerms = (q: string): string[] => [...new Set(tokens(q))];
/** Words too common in this domain to signal relevance on their own. */
// read/write are NOT generic: read-versus-write is often exactly the distinction (SXSSF writes, the event API reads).
const GENERIC = new Set(["workbook", "stream", "file", "larg", "memory", "data", "row", "cell", "sheet", "excel", "xlsx", "valu", "exampl", "java", "code", "use", "using", "new", "problem", "error", "work", "get", "set", "load", "how", "way", "issu", "method", "class", "object", "string", "list", "test"]);
/** Distinctive terms: class names and acronyms in the query (XSSF, XSSFReader → xssf, xssfread), minus avoided ones. */
function distinctiveTerms(query: string, avoid: readonly string[]): string[] {
	const avoided = new Set(avoid.flatMap((a) => [stemWord(a), ...tokens(a)]));
	const out = new Set<string>();
	for (const w of query.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []) {
		if (!isIdent(w) && !/^[A-Z]{3,}$/.test(w)) continue;
		if (avoided.has(stemWord(w))) continue;
		out.add(stemWord(w));
		for (const part of w.match(/[A-Z]{3,}(?=[A-Z][a-z]|$|[^A-Za-z])/g) ?? []) if (!avoided.has(part.toLowerCase())) out.add(part.toLowerCase());
	}
	return [...out];
}
/** Weighted relevance: 3 per distinctive term, 1 per other non-generic term, 0 for generic words.
 *  Measured 2026-12-16: an unweighted 2-term overlap let "workbook" + "stream" admit an answer about
 *  encrypting an SXSSF workbook for a streaming-read question. */
export function relevanceScore(query: string, text: string, avoid: readonly string[] = []): { score: number; need: number } {
	const distinct = distinctiveTerms(query, avoid);
	const plain = queryTerms(query).filter((t) => !GENERIC.has(t) && !distinct.includes(t));
	const toks = tokens(text);
	const have = new Set(toks);
	for (let i = 0; i + 1 < toks.length; i++) have.add(stemWord(toks[i]! + toks[i + 1]!));
	for (const w of text.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []) have.add(stemWord(w));
	const score = 3 * distinct.filter((t) => have.has(t)).length + plain.filter((t) => have.has(t)).length;
	return { score, need: distinct.length ? 4 : 3 };
}
/** Case-insensitive, stemmed term matching. Also matches compounds across case styles: a lowercase
 *  "xssfreader" in the query matches "XSSFReader" in the text (adjacent tokens joined), and vice versa. */
const termOverlap = (terms: readonly string[], text: string): number => {
	const toks = tokens(text);
	const have = new Set(toks);
	for (let i = 0; i + 1 < toks.length; i++) have.add(stemWord(toks[i]! + toks[i + 1]!));
	const joined = new Set((text.match(/[A-Za-z][A-Za-z0-9]*/g) ?? []).map(stemWord));
	return terms.filter((t) => have.has(t) || joined.has(t)).length;
};
const isIdent = (w: string) => /[a-z][A-Z]|^[A-Z]{2,}[a-z]/.test(w) || /[A-Z].*[A-Z]/.test(w);

/** Stack Exchange matches every word, so long natural queries return nothing (measured: 0/8 of a
 *  model's 6-9-word queries). Plan: the library's tag (from the query, else the context), class
 *  names first, filler dropped, then 4 → 3 → 2 terms until something answers (measured: 9/10). */
export function planQueries(query: string, context = ""): { tag?: string; tries: string[] } {
	const tag = TAGS.find(([re]) => re.test(query))?.[1] ?? TAGS.find(([re]) => re.test(context))?.[1];
	const words = (query.match(/[A-Za-z][\w.-]*/g) ?? []).filter((w) => !STOP.has(w.toLowerCase()) && !(tag && TAG_WORDS.has(w.toLowerCase())));
	const ordered = [...new Set([...words.filter(isIdent), ...words.filter((w) => !isIdent(w))])];
	// A single plain word ("Cell") matches thousands of unrelated questions — no answer beats a wrong
	// one. A single distinctive identifier ("XSSFReader") is specific enough on its own.
	if (ordered.length === 0 || (ordered.length === 1 && !isIdent(ordered[0]!))) return { ...(tag ? { tag } : {}), tries: [] };
	const tries = [4, 3, 2, 1].filter((n) => n <= ordered.length).map((n) => ordered.slice(0, n).join(" ")).filter((t) => t.includes(" ") || isIdent(t));
	return { ...(tag ? { tag } : {}), tries: [...new Set(tries)] };
}

/** Relevance-ranked questions that have at least one answer, relaxing the query until one matches. */
export async function stackExchangeSearch(query: string, max = 5, context = "", avoid: readonly string[] = []): Promise<SEQuestion[] | string> {
	const { tag, tries } = planQueries(query, context);
	// Merge the first two tries that match, then order by votes: one narrow try often misses the
	// canonical answer a broader one finds (measured: "SXSSF reading" → the 31-vote answer that
	// corrects exactly the model's mistake; "XSSF streaming event reader" → a 1-vote question).
	const merged = new Map<number, SEQuestion>();
	let matched = 0;
	for (const q of tries) {
		const r = await call(`/search/advanced?order=desc&sort=relevance&site=stackoverflow&answers=1&pagesize=${max}${tag ? `&tagged=${encodeURIComponent(tag)}` : ""}&q=${encodeURIComponent(q)}`);
		if (r.error) return merged.size ? [...merged.values()] : r.error;
		const items = r.items as { question_id: number; title: string; score: number; link: string }[];
		for (const it of items) if (!merged.has(it.question_id)) merged.set(it.question_id, { id: it.question_id, title: decodeHtml(it.title), score: it.score, url: it.link });
		if (items.length && ++matched >= 2) break;
	}
	// Relevance before popularity: a question must share a real word with the query (whole word, light
	// stemming — "SXSSF" is not "XSSF"), ranked by overlap, votes only breaking ties (measured: ranking by
	// votes alone injected an accepted answer about encrypting SXSSF workbooks for a streaming-read question).
	const terms = queryTerms(tries[0] ?? "");
	return [...merged.values()]
		.map((q) => ({ q, o: termOverlap(terms, q.title) }))
		.sort((a, b) => b.o - a.o || b.q.score - a.q.score)
		.slice(0, max)
		.map((x) => ({ ...x.q, query: tries[0] ?? query, avoid }));
}

/** Best answers across the questions: accepted first, then by score; answers scored below 1 are dropped. */
export async function stackExchangeTopAnswers(questions: readonly SEQuestion[], max = 3): Promise<SEAnswer[] | string> {
	if (!questions.length) return [];
	const ids = questions.slice(0, 5).map((q) => q.id).join(";");
	const r = await call(`/questions/${ids}/answers?order=desc&sort=votes&site=stackoverflow&pagesize=20&filter=withbody`);
	if (r.error) return r.error;
	const titles = new Map(questions.map((q) => [q.id, q.title]));
	const rank = new Map(questions.map((q, i) => [q.id, i]));
	const query = questions[0]?.query ?? "";
	const avoid = questions[0]?.avoid ?? [];
	// Relevance gate on the answer itself (title + body), weighted so generic words cannot carry it.
	const rel = (title: string, body: string) => (query ? relevanceScore(query, `${title} ${decodeHtml(body.replace(/<[^>]+>/g, " "))}`, avoid) : { score: 0, need: 0 });
	return (r.items as { answer_id: number; question_id: number; score: number; is_accepted: boolean; body: string }[])
		.filter((a) => a.score >= 1)
		.map((a) => ({ answerId: a.answer_id, questionId: a.question_id, questionTitle: titles.get(a.question_id) ?? "", score: a.score, accepted: a.is_accepted, body: a.body, url: `https://stackoverflow.com/a/${a.answer_id}`, ...((r) => ({ relevance: r.score, need: r.need }))(rel(titles.get(a.question_id) ?? "", a.body)) }))
		.filter((a) => a.relevance >= a.need)
		.sort((a, b) => b.relevance - a.relevance || Number(b.accepted) - Number(a.accepted) || b.score - a.score || (rank.get(a.questionId) ?? 9) - (rank.get(b.questionId) ?? 9))
		.slice(0, max)
		.map(({ relevance: _r, need: _n, ...a }) => a);
}

/** Terms that make a distilled part worth keeping: the query's distinctive identifiers/acronyms
 *  (XSSFSheetXMLHandler, XSSF), lowercased for substring matching against code and prose. */
export function focusTermsOf(query: string, avoid: readonly string[] = []): string[] {
	return distinctiveTerms(query, avoid).filter((t) => t.length >= 3);
}

/** Lines of an oversize code block around the focus hits, fitted to the budget with elision marks. */
function fitCode(code: string, focus: readonly string[], budget: number): string | undefined {
	const lines = code.split("\n");
	const hit = (l: string) => focus.some((t) => l.toLowerCase().includes(t));
	const keep = new Set<number>();
	for (let radius = 12; radius >= 0; radius--) {
		keep.clear();
		lines.forEach((l, i) => {
			if (hit(l)) for (let j = Math.max(0, i - radius); j <= Math.min(lines.length - 1, i + radius); j++) keep.add(j);
		});
		const out: string[] = [];
		let prev = -2;
		for (const i of [...keep].sort((a, b) => a - b)) {
			if (i > prev + 1) out.push("...");
			out.push(lines[i]!);
			prev = i;
		}
		const block = "```\n" + out.join("\n") + "\n```";
		if (keep.size && block.length <= budget) return block;
	}
	return undefined;
}

/** An answer as plain text with fenced code — code blocks that build an avoided construct are dropped.
 *  When the answer exceeds the cap, parts that carry the focus terms (the evidence that made the answer
 *  relevant) are kept first, code before prose, then the rest fills in document order; the output keeps
 *  document order. Measured qwen 2m-r5 T8/T10 (audit F2): document order kept the prose and a date-output
 *  block and cut the code block holding the exact 6-arg XSSFSheetXMLHandler constructor. */
export function distillAnswer(body: string, avoid: readonly string[] = [], cap = ANSWER_CAP, focus: readonly string[] = []): string {
	const teaches = (code: string) => avoid.some((a) => new RegExp(`\\bnew\\s+${a}\\b`).test(code));
	const parts: { text: string; code: boolean; raw: string }[] = [];
	const re = /<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>|<p>([\s\S]*?)<\/p>|<li>([\s\S]*?)<\/li>/g;
	for (const m of body.matchAll(re)) {
		if (m[1] !== undefined) {
			const code = decodeHtml(m[1]).trimEnd();
			if (!teaches(code)) parts.push({ text: "```\n" + code + "\n```", code: true, raw: code });
		} else {
			const text = decodeHtml((m[2] ?? m[3] ?? "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
			if (text) parts.push({ text, code: false, raw: text });
		}
	}
	const total = parts.reduce((n, p) => n + p.text.length + 1, 0);
	const terms = focus.map((t) => t.toLowerCase()).filter(Boolean);
	if (total <= cap || !terms.length) {
		let out = "";
		for (const p of parts) {
			if (out.length + p.text.length + 1 > cap) break;
			out += (out ? "\n" : "") + p.text;
		}
		return out;
	}
	const hits = (p: { raw: string }) => terms.filter((t) => p.raw.toLowerCase().includes(t)).length;
	const order = parts
		.map((p, i) => ({ p, i, score: hits(p) * 2 + (p.code && hits(p) ? 1 : 0) }))
		.sort((a, b) => b.score - a.score || a.i - b.i);
	const chosen = new Map<number, string>();
	let used = 0;
	for (const { p, i, score } of order) {
		const room = cap - used - 1;
		if (room <= 0) break;
		let text: string | undefined = p.text;
		if (text.length > room) text = p.code && score > 0 ? fitCode(p.raw, terms, room) : undefined;
		if (!text) continue;
		// Under cap pressure a code block with no focus term is output/boilerplate (a printed table),
		// not the API usage that made the answer relevant.
		if (p.code && score === 0) continue;
		chosen.set(i, text);
		used += text.length + 1;
	}
	return [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t).join("\n");
}

/** Research: the best answers for the first query that yields any, distilled, with citations. */
export async function stackExchangeResearch(queries: readonly string[], avoid: readonly string[] = [], maxAnswers = 2, context = ""): Promise<{ facts: string; citations: string[] } | string> {
	let lastError = "no stack exchange results";
	for (const q of queries.slice(0, 3)) {
		const qs = await stackExchangeSearch(q, 5, context, avoid);
		if (typeof qs === "string") {
			lastError = qs;
			continue;
		}
		const answers = await stackExchangeTopAnswers(qs, maxAnswers + 2);
		if (typeof answers === "string") {
			lastError = answers;
			continue;
		}
		const sections: string[] = [];
		const citations: string[] = [];
		for (const a of answers) {
			const text = distillAnswer(a.body, avoid, ANSWER_CAP, focusTermsOf(`${q} ${a.questionTitle}`, avoid));
			if (text.length < 60) continue;
			sections.push(`From "${a.questionTitle}" (${a.accepted ? "accepted answer, " : ""}score ${a.score}):\n${text}`);
			citations.push(a.url);
			if (sections.length >= maxAnswers) break;
		}
		if (sections.length) return { facts: sections.join("\n\n"), citations };
	}
	return lastError;
}
