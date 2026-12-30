/**
 * Which tests a run was limited to (`-Dtest=X#y`, `--tests`, `-k`, `-t`), and what that says about a run of all of them
 * (vscode-free, pure). A filtered run answers for the tests it ran and for no other.
 *
 * nemotron adv-focus-r37 T55-T71: `mvn -q test -Dtest=…#testSortSizeDescending` replaced the full run in every request, and
 * two of its three failures were not named again.
 */
import { pattern } from "../../languages/engine/messages";
import { TOOLS } from "../../languages/tools";

const FILTERS = [...new Set(TOOLS.flatMap((t) => t.filter ?? []))];

export function testFilter(command: string): string | undefined {
	// Each runner's file says how it is told which tests to run (`filter`).
	for (const f of FILTERS) {
		const m = pattern(f).exec(command)?.[1];
		if (m) return m.replace(/^["']|["']$/g, "");
	}
	return undefined;
}

/** Whether a filter takes in this test. A pattern that leaves tests out is read as taking in none: nothing is claimed for it. */
export function filterRuns(filter: string, test: { cls: string; name: string }): boolean {
	const like = (pattern: string, text: string) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(text);
	return filter.split(",").map((p) => p.trim()).some((p) => {
		if (!p || p.startsWith("!")) return false;
		// pytest: `tests/test_rows.py::TestRows::test_it[a]`.
		if (/\.py(?:::|$)/.test(p)) {
			const [file, ...inner] = p.split("::");
			const name = inner.pop()?.replace(/\[.*$/, "");
			return (inner.at(-1) ?? file!.split("/").pop()!.replace(/\.py$/, "")) === test.cls && (name === undefined || name === test.name);
		}
		const [cls, methods] = p.split("#");
		const simple = cls!.replace(/^(?:[\w*]+\.)*(?=[A-Z*])/, "");
		if (methods !== undefined) return like(simple, test.cls) && methods.split("+").some((m) => like(m.replace(/\(.*$/, ""), test.name));
		return like(simple, test.cls) || like(p, test.name) || like(p, `${test.cls}.${test.name}`) || like(simple, `${test.cls}.${test.name}`);
	});
}

export interface ScopedRun { seq: number; ok: boolean; family: string; command: string; output: string }

/** The run got as far as the tests. */
const ranTests = (r: ScopedRun): boolean => r.ok || /Tests run:\s*\d+,\s*Failures:/.test(r.output);

/** The runs that still say something, oldest first: per check its last run, where a run of one test replaces only runs of that
 *  test, and one that never got as far as the tests is replaced by any later one that did. */
export function standingRuns<T extends ScopedRun>(runs: readonly T[]): T[] {
	const kept: T[] = [];
	for (const r of runs) {
		const filter = testFilter(r.command);
		for (let i = kept.length - 1; i >= 0; i--) {
			const k = kept[i]!;
			if (k.family !== r.family) continue;
			if (filter === undefined || testFilter(k.command) === filter || (!ranTests(k) && ranTests(r))) kept.splice(i, 1);
		}
		kept.push(r);
	}
	return kept;
}
