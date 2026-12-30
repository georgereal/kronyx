/**
 * Spec-file detection (vscode-free): test files that exist in the workspace
 * before a run starts are the specification the run is measured against. The
 * measured failure shape (qwen on threadestimator-excel-streaming, round 5):
 * compile errors land IN the test file when the implementation's public API
 * doesn't match what the spec expects — the model's instinct is to fix the
 * file the errors point at, i.e. edit the test to fit the implementation.
 * That corrupts the spec silently and converts every later verification into
 * a measurement of nothing.
 *
 * The write.spec-protection rule that used to refuse these edits was removed:
 * any code change is allowed, and tests are judged on the output they produce.
 * This list still feeds the step-signal heuristic (isSpecTestPath).
 */

import { readdir } from "node:fs/promises";
import * as path from "node:path";
import { skipsDir } from "../../tools/buildDirs";

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".kronyx", ".gradle", ".idea", ".venv", "__pycache__", ".next"]);
const MAX_FILES = 5000;

/** Test-directory shape: a path segment named test/tests/__tests__/spec, or
 *  maven/gradle's src/test tree. */
const TEST_DIR = /(^|\/)(tests?|__tests__|spec)(\/|$)/i;

/** Test-file name shapes across the common stacks: junit-ish *Test.java,
 *  JS/TS *.test.* / *.spec.*, python test_*.py / *_test.py, go *_test.go,
 *  ruby *_spec.rb, rust tests/ (dir-shaped, covered above). */
const TEST_NAME = /(^test_.*\.(py|rb)$)|(_test\.(py|go)$)|(Test[s]?\.(java|kt|scala|cs)$)|(\.(test|spec)\.(js|jsx|ts|tsx|mjs|cjs)$)/i;

export const isSpecTestPath = (relPath: string): boolean => {
	const p = relPath.replace(/\\/g, "/");
	const base = p.split("/").pop() ?? p;
	if (TEST_NAME.test(base)) return true;
	// Anything source-shaped inside a test directory counts, fixtures don't.
	if (TEST_DIR.test(p) && /\.(java|kt|scala|js|jsx|ts|tsx|mjs|cjs|py|go|rb|cs)$/i.test(base)) return true;
	return false;
};

/** Workspace-relative paths of every spec-shaped test file present under root.
 *  Bounded like the reference probe — the scan runs once per run at start. */
export async function findSpecTestFiles(root: string): Promise<string[]> {
	const hits: string[] = [];
	let scanned = 0;
	const walk = async (dir: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (scanned >= MAX_FILES) return;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!skipsDir(SKIP_DIRS, entry.name, dir, root) && !entry.name.startsWith(".")) await walk(abs);
				continue;
			}
			scanned++;
			const rel = path.relative(root, abs).replace(/\\/g, "/");
			if (isSpecTestPath(rel)) hits.push(rel);
		}
	};
	await walk(root);
	return hits;
}
