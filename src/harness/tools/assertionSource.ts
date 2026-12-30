/**
 * Failing assertions, quoted from the test source.
 *
 * A test report names where an assertion failed (`ReportTest.defaultKeepsInputOrder:272 <message>`, or a
 * stack frame `(ReportTest.java:272)`) and prints the assertion's message — often the actual output — but
 * not what the assertion checks. That lives only in the test source at the named line. Measured solar
 * adv-v10: 15 turns flipping a field on Report.java:90 while the failing line was
 * `assertTrue(run.out.contains("999999 B"), …)` — the size format, never shown to the model.
 *
 * vscode-free: reads the workspace with node:fs.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { skipsDir } from "../../tools/buildDirs";

export interface AssertionSite {
	/** Workspace-relative path of the test file. */
	path: string;
	line: number;
	/** Test name as the report gave it, e.g. ReportTest.defaultKeepsInputOrder. */
	test: string;
	/** The whole statement starting at that line, whitespace-collapsed. */
	source: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".gradle", ".kronyx", ".idea", ".vscode"]);

/** Finds files named `basename` under the workspace (test trees first), bounded. */
function findByBasename(root: string, basename: string, limit = 3): string[] {
	const found: string[] = [];
	const visit = (dir: string, depth: number) => {
		if (found.length >= limit || depth > 12) return;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			if (found.length >= limit) return;
			if (skipsDir(SKIP_DIRS, name, dir, root)) continue;
			const full = path.join(dir, name);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) visit(full, depth + 1);
			else if (name === basename) found.push(full);
		}
	};
	visit(root, 0);
	return found;
}

/** The statement beginning at 1-based `line`: that line plus continuation lines until one ends a statement. */
export function statementAt(text: string, line: number, maxLines = 6): string | undefined {
	const lines = text.split("\n");
	if (line < 1 || line > lines.length) return undefined;
	const out: string[] = [];
	for (let i = line - 1; i < lines.length && out.length < maxLines; i++) {
		out.push(lines[i]!.trim());
		if (/[;{}]\s*(\/\/.*)?$/.test(lines[i]!.trimEnd())) break;
	}
	const joined = out.join(" ").replace(/\s+/g, " ").trim();
	return joined || undefined;
}

/** Report locations of failing assertions in test sources, in report order, de-duplicated. */
function reportedLocations(output: string): Array<{ file: string; line: number; test: string }> {
	const out: Array<{ file: string; line: number; test: string }> = [];
	const seen = new Set<string>();
	const add = (file: string, line: number, test: string) => {
		const key = `${file}:${line}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ file, line, test });
	};
	for (const raw of output.split("\n")) {
		const l = raw.replace(/\x1b\[[0-9;]*m/g, "");
		// Surefire/failsafe summary: "[ERROR]   ReportTest.defaultKeepsInputOrder:272 message"
		const sure = l.match(/^\[ERROR\]\s+(?:[\w$]+\.)*?([A-Z][\w$]*)\.([\w$]+):(\d+)\b/);
		if (sure) {
			add(`${sure[1]!.replace(/\$.*/, "")}.java`, Number(sure[3]), `${sure[1]}.${sure[2]}`);
			continue;
		}
		// JVM stack frame inside a test class: "at com.x.ReportTest.method(ReportTest.java:272)"
		const frame = l.match(/\bat\s+(?:[\w$]+\.)*([\w$]+)\.([\w$<>]+)\(([\w$]+(?:Test|Tests|IT|Spec)\.(?:java|kt|groovy|scala)):(\d+)\)/);
		if (frame) {
			add(frame[3]!, Number(frame[4]), `${frame[1]}.${frame[2]}`);
			continue;
		}
		// path:line of a test file at line start (pytest "tests/test_x.py:12: AssertionError", go "x_test.go:12:")
		const loc = l.match(/^\s*((?:[\w.-]+\/)*[\w.-]*(?:test|spec)[\w.-]*\.(?:py|go|rs|ts|tsx|js|jsx|rb)):(\d+)\b/i);
		if (loc) add(loc[1]!, Number(loc[2]), path.basename(loc[1]!));
	}
	return out;
}

/** Quotes the failing assertion statements named in a test run's output, from the current test sources. */
export function failingAssertionSites(output: string, workspaceRoot: string, max = 6): AssertionSite[] {
	if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
	const sites: AssertionSite[] = [];
	const byBase = new Map<string, string[]>();
	for (const loc of reportedLocations(output)) {
		if (sites.length >= max) break;
		let candidates: string[];
		if (loc.file.includes("/")) {
			const full = path.resolve(workspaceRoot, loc.file);
			candidates = full.startsWith(path.resolve(workspaceRoot)) && existsSync(full) ? [full] : [];
		} else {
			if (!byBase.has(loc.file)) byBase.set(loc.file, findByBasename(workspaceRoot, loc.file));
			candidates = byBase.get(loc.file)!;
		}
		// An ambiguous basename (two ReportTest.java files) is not quoted: a wrong line is worse than none.
		if (candidates.length !== 1) continue;
		let text: string;
		try {
			text = readFileSync(candidates[0]!, "utf8");
		} catch {
			continue;
		}
		const source = statementAt(text, loc.line);
		if (!source) continue;
		sites.push({ path: path.relative(workspaceRoot, candidates[0]!).split(path.sep).join("/"), line: loc.line, test: loc.test, source: source.length > 300 ? `${source.slice(0, 297)}…` : source });
	}
	return sites;
}
