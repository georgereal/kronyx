/**
 * The task's requirements as a locked list (vscode-free). The user's request is the
 * spec; the board is the model's plan for meeting it. Measured v18-r3 (solar): the
 * request said "xlsx uses the existing ExcelReader unchanged", the board's step said
 * "Refactor ExcelReader ... onto a shared readRows()", and nothing ever compared the
 * two — the plan contradicted the spec for 149 turns.
 *
 * This module parses the numbered/bulleted requirements (plus "Done means:") out of
 * the request, the check commands each names, and the files each says must stay
 * unchanged. The loop records them once per run (`requirements.set`), judges each
 * from evidence (check results after the latest source edit, protected-file hashes)
 * and reports transitions (`requirement.status`).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isVerificationCommand, verificationExitCanBeMasked } from "./verification";
import { checkKey, rankCheck } from "./progress";
import { asksForTests, runsTests } from "./requirementCheck";
import { buildErrors } from "../../languages";
import { proseRequirements } from "./proseRequest";
import { inSkippedDir, skipsDir } from "../../tools/buildDirs";

export interface Requirement {
	/** r1, r2 … in request order; `done` for the "Done means:" clause. */
	id: string;
	text: string;
	/** Check commands the requirement names ("mvn -q compile", "mvn test"). */
	checks: string[];
	/** Names the requirement says must stay unchanged/intact (ExcelReader). */
	protects: string[];
}

export interface ProtectedFile {
	name: string;
	path: string;
	hash: string;
	/** Hash of the text with line endings and trailing whitespace normalized: a file whose text is back to the
	 *  original is unchanged even when an editor dropped its final newline (v9: r1 unmet on a missing "\n"). */
	textHash?: string;
}

/** `unconfirmed`: the run goes on, and nothing but the model's silence speaks for it. The user is told (every unfinished
 *  solution of eval/walk-unfinished.json used to close as met on "the change is made and the tests pass"). */
export type RequirementStatus = "open" | "met" | "unmet" | "unconfirmed";
/** Nothing more is asked of the model for it. Not the same as met: what is shown to a reader asks for the status itself. */
export const isSettled = (s: string | undefined): boolean => s === "met" || s === "unconfirmed";

const ITEM = /^\s*(?:\d+[.)]|[-*•])\s+(.*)$/;
const DONE = /(?:\bDone means:|(?<=^|[.!?]\s|\n)(?:(?:It|This) is )?done (?:means|when)\b:?)\s*([\s\S]*)$/i;

/** Requirements from the request text: the numbered or bulleted items after "Requirements:" (or the
 *  first such list), else what its sentences ask for (proseRequest.ts), plus the "Done means:" clause. Empty when it asks
 *  for no change: a question, a word of agreement, a request to run something. */
export function extractRequirements(text: string): Requirement[] {
	const done = DONE.exec(text);
	const body = done ? text.slice(0, done.index) : text;
	const start = /\bRequirements?:\s*/i.exec(body);
	const listText = start ? body.slice(start.index + start[0].length) : body;
	const items: string[] = [];
	let current: string | undefined;
	const lines = listText.split(/\n/);
	const lastItem = lines.reduce((at, l, i) => (ITEM.test(l) ? i : at), -1);
	// What the request says after its list ("Add tests in the project's style.") is no part of the last item. A wrapped item
	// goes on in the middle of a sentence, or indented (nemotron tiers-r1 java-slug: the tests were a clause of the last item).
	const after: string[] = [];
	const firstItem = lines.findIndex((l) => ITEM.test(l));
	// Before its list, or where it has none, a request can ask for tests just as well ("Find the cause and fix it. Add a test.").
	const before = start ? [body.slice(0, start.index)] : firstItem < 0 ? [body] : lines.slice(0, firstItem);
	for (const [i, raw] of lines.entries()) {
		const m = ITEM.exec(raw);
		if (!m && i > lastItem && lastItem >= 0 && raw.trim() && (current === undefined || (/^[A-Z`]/.test(raw) && /[.!?)`]$/.test(current)))) {
			if (current !== undefined) items.push(current);
			current = undefined;
			after.push(raw.trim());
			continue;
		}
		if (m) {
			if (current !== undefined) items.push(current);
			current = m[1]!.trim();
		} else if (current !== undefined && raw.trim()) {
			current += ` ${raw.trim()}`;
		} else if (current !== undefined && !raw.trim()) {
			items.push(current);
			current = undefined;
		}
	}
	if (current !== undefined) items.push(current);
	const plain = lastItem < 0;
	if (plain) items.splice(0, items.length, ...proseRequirements(body, (t) => namedChecks(t).length > 0));
	if (!plain && (items.length || done) && !items.some(asksForTests)) {
		const asked = [...before, ...after].join(" ").replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+(?=[A-Z`])/).filter(asksForTests);
		if (asked.length) items.push(asked.join(" "));
	}
	const out: Requirement[] = items.filter(Boolean).map((t, i) => ({ id: `r${i + 1}`, text: t, checks: namedChecks(t), protects: protectedNames(t) }));
	if (done && done[1]!.trim()) {
		const t = done[1]!.trim().replace(/\s+/g, " ");
		out.push({ id: "done", text: t, checks: namedChecks(t), protects: protectedNames(t) });
	}
	if (out.length >= 2 || done || plain) return out;
	// A list of one point says no more than its sentences do, so it is read as they are.
	return extractRequirements(text.split("\n").map((l) => { const m = ITEM.exec(l); return m ? l.slice(l.indexOf(m[1]!)) : l; }).join("\n"));
}

/** Whether the request has no list: its requirements are the harness's reading of plain sentences. */
export const isPlainRequest = (text: string): boolean => !text.split("\n").some((l) => ITEM.test(l));

const PLAIN_CHECK = /(?:\.\/)?\b(?:mvnw?|gradlew?|npm|yarn|pnpm|bun|pytest|go|cargo|dotnet|make|tsc)\b(?:\s+(?:-[\w.=:-]+|run|clean|[\w:-]+))*?\s*\b(?:compile|test|build|verify|check|install|package|tsc|vet)\b|\bpytest\b|\btsc\b/g;

/** Check commands named in a requirement or step text, backticked or plain, in order, deduplicated. */
export function namedChecks(text: string): string[] {
	const found: Array<{ at: number; cmd: string }> = [];
	for (const m of text.matchAll(/`([^`]+)`/g)) if (isVerificationCommand(m[1]!.trim())) found.push({ at: m.index!, cmd: m[1]!.trim() });
	const plain = text.replace(/`[^`]*`/g, (s) => " ".repeat(s.length));
	for (const m of plain.matchAll(PLAIN_CHECK)) {
		const cmd = m[0].trim();
		if (isVerificationCommand(cmd)) found.push({ at: m.index!, cmd });
	}
	const seen = new Set<string>();
	return found.sort((a, b) => a.at - b.at).map((f) => f.cmd).filter((c) => (seen.has(c) ? false : (seen.add(c), true)));
}

const KEEP_WORDS = /\b(?:unchanged|unmodified|untouched|intact|as[- ]is)\b|\b(?:do not|don't|must not|never)\s+(?:modify|change|edit|touch|alter|rewrite)\b/i;

/** Code names (CamelCase types or file names) in the clauses that say something must stay as it is. */
export function protectedNames(text: string): string[] {
	const out = new Set<string>();
	for (const clause of text.split(/[.;:,](?=\s)|\n/)) {
		if (!KEEP_WORDS.test(clause)) continue;
		for (const m of clause.matchAll(/\b([A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+)(?:\.\w+)?\b|\b([\w-]+\.(?:java|kt|ts|tsx|js|py|go|rs|cs))\b/g)) {
			const name = (m[1] ?? m[2]!).replace(/\.\w+$/, "");
			out.add(name);
		}
	}
	return [...out];
}

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".kronyx", ".gradle", ".idea", ".vscode", "vendor", "__pycache__"]);
const SOURCE = /\.(java|kt|scala|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|cpp|cc|c|h|hpp|swift|rb|php)$/i;

/** A path whose edit changes what a build or test checks. */
export function isSourceEditPath(p: string): boolean {
	return SOURCE.test(p);
}

const BUILD_FILES = /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|package\.json|tsconfig[\w.-]*\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt|setup\.py|CMakeLists\.txt|Makefile|\.csproj)$/;
/** A build/dependency configuration file — editing it changes what compiles. */
export function isBuildFile(path: string): boolean {
	return BUILD_FILES.test(path.replace(/\\/g, "/"));
}

const PROSE = /\.(?:md|markdown|rst|adoc|log)$/i;

/** A path whose edit can change what a run gives: code, a build file, or a file the program or a test reads (a fixture,
 *  a resource). Prose and build output cannot. One answer for every rule that asks "has anything changed since that
 *  failure": the refusal of an unchanged rerun, what is stale, and Next (nemotron csv-input, 2026-12-27: the tests failed on two
 *  missing .csv fixtures, the model wrote both, and the rerun was refused because "no successful edit has landed"). */
export function changesRun(p: string): boolean {
	if (isSourceEditPath(p) || /(?:^|\/)Makefile$/.test(p)) return true;
	const parts = p.replace(/\\/g, "/").replace(/^\.\//, "").split("/");
	// A .txt is a note unless it sits where programs and tests keep their inputs.
	if (/\.txt$/i.test(p) && !parts.some((d) => /^(?:resources|fixtures?|testdata|data|inputs?)$/i.test(d))) return false;
	return !PROSE.test(p) && !inSkippedDir(SKIP_DIRS, parts.join("/")) && /\.\w+$/.test(parts.at(-1) ?? "");
}

/** Same hash as the workspace observer (`createFsWorkspaceObserver`), so baselines compare with observations. */
export function fileHash(buf: Buffer | string): string {
	return createHash("sha1").update(buf).digest("hex").slice(0, 16);
}

/** Hash of a file's text as a reader sees it: CRLF as LF, trailing whitespace on each line and at the end ignored. */
export function textHash(buf: Buffer | string): string {
	const text = (typeof buf === "string" ? buf : buf.toString("utf8")).replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\s+$/, "");
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** Workspace production files whose stem is a protected name (test files are never what "unchanged" names). */
export function resolveProtected(root: string, names: readonly string[]): ProtectedFile[] {
	if (!names.length || !root) return [];
	const wanted = new Set(names);
	const out: ProtectedFile[] = [];
	let seen = 0;
	const walk = (dir: string): void => {
		if (seen > 4000) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (e.name.startsWith(".")) continue;
			const p = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (!skipsDir(SKIP_DIRS, e.name, dir, root)) walk(p);
				continue;
			}
			seen++;
			if (!SOURCE.test(e.name)) continue;
			const stem = e.name.replace(/\.\w+$/, "");
			if (!wanted.has(stem) || /(Test|Tests|Spec)$/.test(stem)) continue;
			const rel = path.relative(root, p).split(path.sep).join("/");
			if (/(^|\/)(test|tests|__tests__|spec)\//i.test(rel)) continue;
			try {
				const buf = fs.readFileSync(p);
				out.push({ name: stem, path: rel, hash: fileHash(buf), textHash: textHash(buf) });
			} catch {
				/* unreadable — not protectable */
			}
		}
	};
	walk(root);
	return out;
}

const MODIFY = /\b(?:refactor|modif(?:y|ies|ying)|chang(?:e|es|ing)|updat(?:e|es|ing)|rewrit(?:e|es|ing)|edit(?:s|ing)?|replac(?:e|es|ing)|extend(?:s|ing)?|mov(?:e|es|ing)|renam(?:e|es|ing)|restructur(?:e|es|ing)|split(?:s|ting)?|merg(?:e|es|ing))\b/i;
const NEGATED = /\b(?:without|not|never|don't|no)\s+(?:\w+\s+){0,2}(?:refactor|modif|chang|updat|rewrit|edit|replac|touch)/i;

/** A step that plans to modify a protected file: it names the file's stem next to a modify verb and is not
 *  phrased as keeping it ("keep ExcelReader unchanged", "without modifying ExcelReader"). */
export function stepConflict(stepText: string, protectedFiles: readonly ProtectedFile[]): ProtectedFile | undefined {
	for (const f of protectedFiles) {
		if (!new RegExp(`\\b${f.name}\\b`).test(stepText)) continue;
		if (KEEP_WORDS.test(stepText) || NEGATED.test(stepText)) continue;
		// The change has to be to the file: a modify verb with its name close behind, or work placed in it. "Add a parser in
		// ThreadEstimator …, converting sizes like ExcelReader" was reported as a change to ExcelReader in every live run.
		if (new RegExp(`(?:${MODIFY.source})(?:(?:\\W+\\w+){0,4}?\\W+(?:of|the|existing|class|both|and))?\\W+${f.name}\\b|\\b(?:to|in|into|inside)\\s+(?:the\\s+)?\\W?${f.name}\\b`, "i").test(stepText)) return f;
	}
	return undefined;
}

/** A file's text hash on disk now (null when missing, undefined when unreadable for another reason). */
export function currentTextHash(root: string, rel: string): string | null | undefined {
	if (!fs.existsSync(root)) return undefined;
	const p = path.join(root, rel);
	try {
		return textHash(fs.readFileSync(p));
	} catch {
		return fs.existsSync(p) ? undefined : null;
	}
}

/** A file's hash on disk now (null when missing), for hosts without a workspace observer. */
export function currentFileHash(root: string, rel: string): string | null {
	try {
		return fileHash(fs.readFileSync(path.join(root, rel)));
	} catch {
		return null;
	}
}

/** One finished check, as the loop reads it from the log. */
export interface CheckRun {
	seq: number;
	command: string;
	ok: boolean;
	output: string;
	/** The shell line can hide the check's exit (computed from the full command when absent). */
	masked?: boolean;
}

/** The check proved a pass: it ran, its exit can be trusted or its output proves the pass. A masked
 *  `mvn -q compile | tail` with no summary proves nothing (v18: it closed a "compile and test" step
 *  before any code was written). */
export function provesPass(run: CheckRun): boolean {
	if (!run.ok) return false;
	const rank = rankCheck(run.ok, run.output);
	if (!rank) return false;
	if (!(run.masked ?? verificationExitCanBeMasked(run.command, run.output))) return rank[0] >= 1;
	return rank[0] === 3 || /BUILD SUCCESS/.test(run.output);
}

/** The run's result proves it failed: an unmasked non-zero exit, or output that shows the failure. */
export function provesFail(run: CheckRun): boolean {
	const rank = rankCheck(run.ok, run.output);
	if (run.ok && !rank) return false;
	if (rank && (rank[0] === 0 || rank[0] === 2)) return true;
	return !run.ok && !(run.masked ?? verificationExitCanBeMasked(run.command, run.output));
}

/** The latest run that says whether the tests pass, else the latest one: a run cut off by `head` or hidden by a filter takes
 *  nothing back that an earlier run on the same code showed. */
export const latestTelling = (runs: readonly CheckRun[]): CheckRun | undefined => runs.filter((r) => provesPass(r) || provesFail(r)).at(-1) ?? runs.at(-1);

/** Whether `run` covers the named check: a named test command needs a test run with the same (or no)
 *  filter; a named compile is covered by any compile or test run. */
export function runCovers(named: string, run: CheckRun): boolean {
	if (!isVerificationCommand(run.command)) return false;
	if (runsTests(named)) {
		if (!runsTests(run.command)) return false;
		const want = checkKey(named).split(":")[1];
		const got = checkKey(run.command).split(":")[1];
		return !got || got === want;
	}
	return true;
}

/** The latest covering run of each named check, judged against the latest source edit: met when every
 *  named check has a proven pass after it, unmet when the latest covering run after it proved a failure. */
export function checksStatus(named: readonly string[], runs: readonly CheckRun[], lastEditSeq: number): { status: RequirementStatus; missing: string[]; failing: string[] } {
	const missing: string[] = [];
	const failing: string[] = [];
	for (const n of named) {
		const after = runs.filter((r) => r.seq > lastEditSeq && runCovers(n, r));
		const latest = latestTelling(after);
		if (latest && provesPass(latest)) continue;
		// Tests that ran and failed ran on compiled code: a named compile passed in that run, whatever the tests say.
		if (latest && !runsTests(n) && isVerificationCommand(n) && runsTests(latest.command) && /Tests run: [1-9]/.test(latest.output) && !buildErrors(latest.output).length) continue;
		if (latest && provesFail(latest)) failing.push(n);
		else missing.push(n);
	}
	return { status: failing.length ? "unmet" : missing.length ? "open" : "met", missing, failing };
}
