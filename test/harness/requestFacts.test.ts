/** What a request names, looked for in the code: it must find what an unfinished solution leaves out (eval/walk-unfinished.json)
 *  and say nothing about a finished one. */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { lookedFor, sayMissing, statedNames, statedOptions, statedUses, type StatedNames } from "../../src/harness/tools/requestNames";
import { extractRequirements } from "../../src/harness/tools/requirements";
import { statedShapes, notAsStated } from "../../src/languages/engine/stated";
import { languageOf } from "../../src/languages";
import { isTestPath } from "../../src/harness/tools/requirementCheck";
import { PROJECTS, filesUnder, startOf, type EvalProject } from "../../eval/projects";
import { unfinishedFiles, type Unfinished } from "../../eval/walkPartial";

type File = { path: string; text: string };
const code = (f: string) => !!languageOf(f) && !isTestPath(f);
const startFiles = (p: EvalProject): File[] => filesUnder(startOf(p)).filter((f) => languageOf(f)).map((f) => ({ path: f, text: fs.readFileSync(path.join(startOf(p), f), "utf8") }));
const over = (start: File[], files: Iterable<readonly [string, string]>): File[] => { const all = new Map(start.map((f) => [f.path, f.text])); for (const [f, t] of files) if (languageOf(f)) all.set(f, t); return [...all].map(([p, text]) => ({ path: p, text })); };
const parts = (m: StatedNames) => [...m.names, ...m.examples, ...(m.places ?? []).map((x) => `${x.name} in ${x.file}`), ...(m.untouched ?? [])];
/** As the loop does it: only what no file had when the run began. */
function left(p: EvalProject, files: File[], id?: string): string[] {
	const start = startFiles(p);
	return extractRequirements(p.task).filter((r) => r.id !== "done" && (!id || r.id === id)).flatMap((r) => {
		const brings = parts(lookedFor(r, p.task, start, code));
		const now = lookedFor(r, p.task, files, code);
		const said = sayMissing({ names: now.names.filter((n) => brings.includes(n)), examples: now.examples.filter((n) => brings.includes(n)), places: now.places!.filter((x) => brings.includes(`${x.name} in ${x.file}`)), unread: now.unread!.filter((n) => brings.includes(n)), untouched: now.untouched!.filter((n) => brings.includes(n)) });
		return said ? [`${r.id}: ${said}`] : [];
	});
}

describe("what a request names", () => {
	it.each(PROJECTS.map((p) => [p.id, p] as const))("is all found in the finished solution of %s", (_, p) => {
		const files = over(startFiles(p), filesUnder(path.join(p.dir, "reference")).map((f) => [f, fs.readFileSync(path.join(p.dir, "reference", f), "utf8")] as const));
		// An example value a test does not use is only asked about: other values may show the same.
		expect(left(p, files).filter((l) => !/^r\d+: no code or test uses its examples? [^;]*$/.test(l))).toEqual([]);
		for (const r of extractRequirements(p.task)) {
			const shapes = statedShapes(r.text);
			for (const l of new Set(files.map((f) => languageOf(f.path)!))) if (l.declares) expect(notAsStated(shapes, files.filter((f) => languageOf(f.path) === l), l.declares)).toEqual([]);
		}
	});
	const cases = (JSON.parse(fs.readFileSync("eval/walk-unfinished.json", "utf8")) as Unfinished[]).filter((u) => u.names && u.names !== "getCust");
	it.each(cases.map((u) => [u.project, u.names!, u] as const))("says for %s that %s is missing", (project, name, u) => {
		const p = PROJECTS.find((x) => x.id === project)!;
		const said = left(p, over(startFiles(p), unfinishedFiles(p, u)), u.leaves);
		expect(said.join()).toContain(name);
	});
	it("takes names without code marks only when nothing else is written like them", () => {
		expect(statedNames("GET /tasks takes done and dueBefore; runs on macOS, iPhone, JavaScript, see docs/userGuide.md.").names).toEqual(["dueBefore"]);
		expect(statedNames("`idle()` waits, `static List<Rule> load(Path file)` reads, `f(x)` and `true` too.").names).toEqual(["idle", "load"]);
	});
	it("does not take the faulty output for an example to meet", () => {
		expect(statedNames("One hour is printed as `60m 0s`. They should be `1h 0m 0s`.").examples).toEqual(["1h 0m 0s"]);
	});
	it("knows options, and which class has to use what", () => {
		expect(statedOptions("`secret: true` and `add(job, { retries, delay })`, `{ a }`, `rule 2: level`")).toEqual(["secret", "retries", "delay"]);
		const files = ["src/report.ts", "src/CsvExport.py", "src/TextExport.py"];
		expect(statedUses("All exporters use Pricing.", "The two exporters here (CsvExport and TextExport) differ.", files)).toEqual([{ name: "Pricing", file: "src/CsvExport.py" }, { name: "Pricing", file: "src/TextExport.py" }]);
		expect(statedUses("CsvExport has no `total` any more. CsvExport gets a column, `currency`.", "", files)).toEqual([{ name: "currency", file: "src/CsvExport.py" }]);
	});
});
