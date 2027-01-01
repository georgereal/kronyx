/**
 * Fuzzy path resolution for board step signals (vscode-free). Plans are often written before the
 * files are read, so their paths are guesses (measured 2026-12-16: the plan said
 * src/main/java/excel/ExcelReader.java; the file is src/main/java/com/threadestimator/ExcelReader.java,
 * and an exact-path gate refused 11 edits to the right file). The harness owns the facts: it corrects
 * each signal path against the real workspace before the step reaches the board.
 *
 * Order: exact path → same file name (case-insensitive; several → most shared trailing directories)
 * → fuzzy file name (same extension, small edit distance or containment; unique best only) → a new
 * file keeps its name but follows the directory the plan's other corrected paths moved to.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { skipsDir } from "../../tools/buildDirs";

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".kronyx", ".gradle", ".idea", ".vscode", "vendor", "__pycache__", ".next", "coverage"]);
const MAX_FILES = 20_000;

export function workspaceFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		if (out.length >= MAX_FILES) return;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (e.name.startsWith(".") || skipsDir(SKIP_DIRS, e.name, dir, root)) continue;
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push(path.relative(root, p).split(path.sep).join("/"));
		}
	};
	walk(root);
	return out;
}

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
const base = (p: string): string => p.split("/").pop() ?? p;
const dir = (p: string): string => p.split("/").slice(0, -1).join("/");
const ext = (p: string): string => (base(p).includes(".") ? base(p).split(".").pop()!.toLowerCase() : "");
const stem = (p: string): string => base(p).replace(/\.[^.]+$/, "").toLowerCase();

function editDistance(a: string, b: string): number {
	const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
	for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
	for (let i = 1; i <= a.length; i++)
		for (let j = 1; j <= b.length; j++) dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
	return dp[a.length]![b.length]!;
}

const sharedTail = (a: string, b: string): number => {
	const x = a.split("/").reverse();
	const y = b.split("/").reverse();
	let n = 0;
	while (n < x.length && n < y.length && x[n]!.toLowerCase() === y[n]!.toLowerCase()) n++;
	return n;
};

/** Unique best candidate by shared trailing directories, or undefined on a tie. */
function best(wanted: string, candidates: string[]): string | undefined {
	if (candidates.length === 1) return candidates[0];
	const scored = candidates.map((c) => ({ c, s: sharedTail(wanted, c) })).sort((a, b) => b.s - a.s);
	return scored[0] && scored[0].s > (scored[1]?.s ?? -1) ? scored[0].c : undefined;
}

/** The real path a guessed path most likely means, or undefined when nothing existing matches. */
export function resolveExisting(wanted: string, files: readonly string[], opts: { fuzzy?: boolean } = {}): string | undefined {
	const w = norm(wanted);
	if (!w) return undefined;
	if (files.includes(w)) return w;
	const suffix = files.filter((f) => f.endsWith(`/${w}`));
	if (suffix.length) return best(w, suffix);
	const sameName = files.filter((f) => base(f).toLowerCase() === base(w).toLowerCase());
	if (sameName.length) return best(w, sameName);
	if (opts.fuzzy === false) return undefined;
	const e = ext(w);
	const s = stem(w);
	if (!e || s.length < 4) return undefined;
	const fuzzy = files
		.filter((f) => ext(f) === e)
		.map((f) => ({ f, d: editDistance(stem(f), s), contains: stem(f).includes(s) || s.includes(stem(f)) }))
		.filter((x) => x.d <= Math.max(1, Math.floor(s.length / 5)) || (x.contains && Math.min(stem(x.f).length, s.length) >= 5));
	if (!fuzzy.length) return undefined;
	const minD = Math.min(...fuzzy.map((x) => x.d));
	return best(w, fuzzy.filter((x) => x.d === minD).map((x) => x.f));
}

/** Correct every step's signal path (and its mention in the step text) against the workspace. */
export function resolveStepPaths<S extends { text: string; signal?: { tool: string; path?: string } }>(steps: readonly S[], files: readonly string[]): { steps: S[]; corrected: number } {
	const dirMoves = new Map<string, string>();
	let corrected = 0;
	const first = steps.map((step) => {
		const p = step.signal?.path;
		if (!p || p.includes(" ")) return step;
		// A write step may name a new file: only the same file name resolves, never a near one (nemotron
		// adv-v10-plan-r8: "Create …/ThreadEstimatorTest.java" became "Create …/ThreadEstimator.java", the main program).
		const real = resolveExisting(p, files, { fuzzy: !WRITE_SHAPED.test(step.signal!.tool) });
		if (!real || real === norm(p)) return step;
		if (dir(norm(p)) !== dir(real)) dirMoves.set(dir(norm(p)), dir(real));
		corrected++;
		return { ...step, text: step.text.split(p).join(real), signal: { ...step.signal!, path: real } };
	});
	// New files (nothing existing matches) follow the directory their sibling paths moved to.
	const out = first.map((step) => {
		const p = step.signal?.path;
		if (!p || resolveExisting(p, files, { fuzzy: !WRITE_SHAPED.test(step.signal!.tool) })) return step;
		const moved = dirMoves.get(dir(norm(p)));
		if (moved === undefined) return step;
		const real = moved ? `${moved}/${base(p)}` : base(p);
		corrected++;
		return { ...step, text: step.text.split(p).join(real), signal: { ...step.signal!, path: real } };
	});
	// A read-shaped signal whose path names nothing in the workspace (a glob, a guessed file) can never
	// be hit, so its step can never close. Drop the path: the step's evidence is the investigating itself.
	// Audit F6 (2m-r5 E16): `*XlsxReader*.java` and `src/test/java/**/*XSSF*Event*.java` kept the sketch
	// open for the whole run. Write signals keep theirs — a new file is legitimately absent.
	const final = out.map((step) => {
		const sig = step.signal;
		if (!sig?.path || !READ_SHAPED.test(sig.tool)) return step;
		if (!/[*?[\]{}]/.test(sig.path) && (resolveExisting(sig.path, files) || files.some((f) => f.startsWith(`${norm(sig.path!).replace(/\/$/, "")}/`)))) return step;
		corrected++;
		const { path: _dropped, ...rest } = sig;
		return { ...step, signal: rest as typeof sig };
	});
	return { steps: final, corrected };
}

const WRITE_SHAPED = /^(?:write_file|edit_file|replace_lines|undo_edit|file_editor|apply_patch|append_file|insert_lines)$/;
const READ_SHAPED = /^(?:read_file|read_files|open_file|search_files|list_files|explore_codebase)$/;
