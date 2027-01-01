/**
 * The project's own tests on the code as it was before the run and as it is now, in two copies outside the project
 * (vscode-free). For a request that reworks code that is there: what the tests do not assert can still have changed.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { failedTests } from "../../context/ingest/testFailures";
import { languageOf } from "../../languages";
import { differences, readTouched, readWatched, renderDifferences, touchedFiles, type SeenIn, type Watched } from "../../languages/engine/watch";
import { skipsDir } from "../../tools/buildDirs";

/** Files the run changed (`before`: as they were) and made (`before` undefined), and the project's own test files. */
export interface Rework { changed: ReadonlyArray<{ path: string; before: string | undefined }>; tests: ReadonlyArray<{ path: string; text: string }> }
export type RunIn = (command: string) => Promise<{ ok: boolean; output: string; refused?: boolean }>;

/** What was installed is not copied: it is the same for both. */
const LINKED = new Set(["node_modules", ".venv", "venv"]);
const LEFT = new Set([".git", ".kronyx", ".vscode", ".idea", ".gradle", "__pycache__", ".pytest_cache", "target", "build", "dist", "out", "coverage"]);
const MOST_FILES = 5000, MOST_BYTES = 80_000_000;

/** Copies the project; false when it is too large for that. */
function copyProject(root: string, to: string): boolean {
	let files = 0, bytes = 0;
	const walk = (rel: string): boolean => {
		mkdirSync(path.join(to, rel), { recursive: true });
		for (const name of readdirSync(path.join(root, rel))) {
			const from = path.join(root, rel, name), there = path.join(to, rel, name);
			const stat = lstatSync(from);
			if (LINKED.has(name)) { symlinkSync(from, there); continue; }
			if (stat.isSymbolicLink()) { if (existsSync(from)) symlinkSync(path.resolve(path.dirname(from), from), there); continue; }
			if (stat.isDirectory()) { if (!skipsDir(LEFT, name, rel) && !walk(path.join(rel, name))) return false; continue; }
			if (!stat.isFile()) continue;
			if (++files > MOST_FILES || (bytes += stat.size) > MOST_BYTES) return false;
			copyFileSync(from, there);
		}
		return true;
	};
	return walk("");
}

const quoted = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const kept = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

/** The differences in words, or undefined when there are none or the comparison could not be made: the old tests do not build
 *  against the new code, the project is too large, a run was refused. It never says that nothing changed. */
export async function compareBehaviour(root: string, work: Rework, command: string, run: RunIn): Promise<string | undefined> {
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-compare-"));
	try {
		const watchedFiles: Array<{ path: string; out: string; watched: Watched }> = [];
		const make = (side: "before" | "now"): string | undefined => {
			const copy = path.join(dir, side);
			if (!copyProject(root, copy)) return undefined;
			for (const c of work.changed) {
				const own = work.tests.some((t) => t.path === c.path);
				// A test the run wrote is about the new code; the project's own are put in below, on both sides.
				if (c.before === undefined ? side === "before" || !!languageOf(c.path)?.tests?.names(readFileSync(path.join(root, c.path), "utf8")).length : false) rmSync(path.join(copy, c.path), { force: true });
				else if (side === "before" && !own && c.before !== undefined) { mkdirSync(path.dirname(path.join(copy, c.path)), { recursive: true }); writeFileSync(path.join(copy, c.path), c.before); }
			}
			work.tests.forEach((t, i) => {
				const had = watchedFiles.find((w) => w.path === t.path);
				const out = had?.out ?? path.join(dir, `seen-${i}`);
				const w = had?.watched ?? languageOf(t.path)?.tests?.watch?.(t.text, t.path, out);
				if (w && !had) watchedFiles.push({ path: t.path, out, watched: w });
				mkdirSync(path.dirname(path.join(copy, t.path)), { recursive: true });
				writeFileSync(path.join(copy, t.path), w?.source ?? t.text);
			});
			return copy;
		};
		const go = async (copy: string) => {
			for (const w of watchedFiles) rmSync(w.out, { force: true });
			const r = await run(`cd ${quoted(copy)} && ${command}`);
			return { ...r, failed: failedTests(r.output), ...(() => { const all = watchedFiles.map((w) => kept(w.out)); return { seen: all.map(readWatched), touched: all.map(readTouched) }; })() };
		};
		const old = make("before");
		const now = old && make("now");
		if (!old || !now || !watchedFiles.length) return undefined;
		const a = await go(old);
		// Red as it was, for a reason the copies may have made: nothing can be said by comparing.
		if (a.refused || !a.ok || !a.seen.some((s) => s.size)) return undefined;
		const b = await go(now);
		if (b.refused || (!b.ok && !b.failed.length)) return undefined;
		const all = (again?: Array<Map<number, string[]>>): SeenIn[] => watchedFiles.map((w, i) => ({ path: w.path, places: w.watched.places, before: a.seen[i]!, now: b.seen[i]!, ...(again ? { again: again[i]! } : {}) }));
		let found = differences(all());
		if (found.length) found = differences(all((await go(old)).seen));
		const touched = touchedFiles(watchedFiles.map((w, i) => ({ path: w.path, places: w.watched.places, before: a.touched[i]!, now: b.touched[i]! })));
		return renderDifferences(found, b.failed.map((f) => ({ name: f.name, message: f.message[0] })), touched);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

