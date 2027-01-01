/** What a library feature that is new to the project needs, read from the installed version. None of this is about one library. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildStamp, type ClasspathIndex } from "../../src/languages/java/classpathFacts";
import { javaGuide, meantClasses, newClasses } from "../../src/languages/java/libraryGuide";
import { nodeGuide } from "../../src/languages/node/libraryGuide";
import { pythonGuide, requirementsIn } from "../../src/languages/python/libraryGuide";

let root = "";
let index: ClasspathIndex;
const put = (f: string, t: string) => { const at = path.join(root, f); mkdirSync(path.dirname(at), { recursive: true }); writeFileSync(at, t); return at; };
const none = new Set<string>();

beforeAll(() => {
	root = mkdtempSync(path.join(tmpdir(), "library-guide-"));
	const src = [
		put("java/src/org/chart/pdf/PDFChartWriter.java", `package org.chart.pdf;
/** Writes charts. <pre>{@code
 * Theme theme = Theme.load("plain");
 * PDFChartWriter writer = new PDFChartWriter(theme, new Labels() { });
 * writer.write(out);
 * }</pre> */
public class PDFChartWriter { public PDFChartWriter(org.chart.Theme t, Labels l) {} public void write(java.io.OutputStream o) {} public interface Labels { String label(int n); } }`),
		put("java/src/org/chart/Theme.java", "package org.chart; public class Theme { private Theme() {} public static Theme load(String name) { return null; } }"),
	];
	execFileSync("javac", ["-d", path.join(root, "java/out"), ...src]);
	execFileSync("jar", ["cf", path.join(root, "java/chart-2.1.jar"), "-C", path.join(root, "java/out"), "."]);
	execFileSync("jar", ["cf", path.join(root, "java/chart-2.1-sources.jar"), "-C", path.join(root, "java/src"), "."]);
	const jar = path.join(root, "java/chart-2.1.jar");
	const names = { "org.chart.pdf.PDFChartWriter": "org.chart.pdf.PDFChartWriter", "org.chart.pdf.PDFChartWriter.Labels": "org.chart.pdf.PDFChartWriter$Labels", "org.chart.Theme": "org.chart.Theme" };
	index = { classes: new Map(Object.keys(names).map((k) => [k, jar])), binaryNames: new Map(Object.entries(names)), bySimple: new Map(Object.keys(names).map((k) => [k.split(".").pop()!, [k]])), classpath: jar, complete: true } as unknown as ClasspathIndex;
	put("node/package.json", '{"dependencies":{"ledgerly":"^3.0.0"}}');
	put("node/node_modules/ledgerly/package.json", '{"name":"ledgerly","version":"3.2.0","types":"lib/index.d.ts"}');
	put("node/node_modules/ledgerly/lib/index.d.ts", 'export * from "./book";\nexport { openStore } from "./store";\nexport type Input = string;\nexport declare function input(x: string): string;\n');
	put("node/node_modules/ledgerly/lib/book.d.ts", 'import { Store } from "./store";\n/** A book. { */\nexport declare class LedgerBook {\n    constructor(store: Store, name?: string);\n    private secret(): void;\n    append(row: Record<string, number>): Promise<void>;\n}\ndeclare function hidden(): void;\n');
	put("node/node_modules/ledgerly/lib/store.d.ts", "export interface Store {\n    get(key: string): string;\n}\nexport declare function openStore(path: string): Promise<Store>;\n");
	put("node/node_modules/ledgerly/README.md", '# ledgerly\n```sh\nnpm i ledgerly\n```\n```js\nimport { LedgerBook } from "ledgerly";\n```\n```js\nimport { LedgerBook, openStore } from "ledgerly";\nconst book = new LedgerBook(await openStore("a.db"));\nawait book.append({ total: 1 });\n```\n');
	const site = "py/.venv/lib/python3.12/site-packages";
	put(`${site}/plotkit/__init__.py`, 'raise SystemExit("imported!")\nfrom .bars import BarChart\n');
	put(`${site}/plotkit/bars.py`, 'class Axis:\n    @classmethod\n    def linear(cls, top: int) -> "Axis": ...\n\nclass BarChart:\n    """Draws bars.\n\n    >>> chart = BarChart(Axis.linear(10))\n    >>> chart.save("a.svg")\n    """\n    def __init__(self, axis: Axis, *, title: str = ""): ...\n    def save(self, path: str) -> None: ...\n    def _draw(self): ...\n');
	put(`${site}/plot_kit-1.4.dist-info/METADATA`, "Name: plot-kit\nVersion: 1.4\n\nPlots.\n");
	put(`${site}/plot_kit-1.4.dist-info/top_level.txt`, "plotkit\n");
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("Java", () => {
	const App = "import org.chart.Theme;\nclass App { Theme t; }";
	it("names what each part needs, where it comes from, and the library's own example", async () => {
		const g = (await javaGuide("Write the report with a PDFChartWriter.", index, [App], none))!;
		expect(g.names).toEqual(["PDFChartWriter"]);
		expect(g.text).toContain("New to this project: `PDFChartWriter` from chart-2.1.");
		expect(g.text).toContain("PDFChartWriter(Theme t, PDFChartWriter.Labels l)");
		expect(g.text).toContain("- `Theme` comes from `Theme.load(String name)`.");
		expect(g.text).toContain("`PDFChartWriter.Labels` is an interface that you implement:\n  `String label(int n)`");
		expect(g.text).toContain('Theme theme = Theme.load("plain");');
	});
	it("takes no file the plan writes for a misremembered library class", () => {
		expect(newClasses("Write it with the PDFChartPrinter.", index, [App])).toEqual(["org.chart.pdf.PDFChartWriter"]);
		expect(newClasses("Write src/main/java/a/PDFChartPrinter.java with the PDFChartPrinter.", index, [App])).toEqual([]);
	});
	it("finds a class named in plain words, but not by words that stand apart", () => {
		expect(meantClasses("Use the PDF chart writer for this", index)).toEqual(["org.chart.pdf.PDFChartWriter"]);
		expect(meantClasses("Send a PDF. The chart is drawn before the last writer ends.", index)).toEqual([]);
	});
	it("takes the nearest class for one that does not exist", () => {
		expect(newClasses("Use PDFChartRenderer", index, [App])).toEqual(["org.chart.pdf.PDFChartWriter"]);
	});
	it("says nothing about what the project uses already, was shown, or did not ask for", async () => {
		expect(await javaGuide("Change the PDFChartWriter call", index, ["class A { org.chart.pdf.PDFChartWriter w; }"], none)).toBeUndefined();
		expect(await javaGuide("Use PDFChartWriter", index, [App], new Set(["PDFChartWriter"]))).toBeUndefined();
		expect(await javaGuide("Rename the total", index, [App], none)).toBeUndefined();
	});
});

describe("Node", () => {
	const guide = (text: string, sources: string[] = [], done = none) => nodeGuide(path.join(root, "node"), text, sources, done);
	it("reads the declarations and the readme", () => {
		const g = guide("Keep the totals with ledgerly: a LedgerBook per year")!;
		expect(g.names).toEqual(["LedgerBook"]);
		expect(g.text).toContain("from ledgerly 3.2.0");
		expect(g.text).toContain("append(row: Record<string, number>): Promise<void>");
		expect(g.text).not.toContain("secret");
		expect(g.text).toContain("- `Store` comes from `openStore(path)`.");
		expect(g.text).toContain('new LedgerBook(await openStore("a.db"))');
	});
	it("takes the nearest export for one that does not exist, and no plain word for a name", () => {
		expect(guide("Call ledgerly.openLedgerStore first")!.names).toEqual(["openStore", "LedgerBook"]);
		expect(guide("Check the input with ledgerly")!.names).toEqual([]);
	});
	it("counts a part shown before as at hand", () => {
		const g = guide("Then ledgerly.LedgerBook", [], new Set(["openStore"]))!;
		expect(g.names).toEqual(["LedgerBook"]);
		expect(g.text).toContain("- `Store` comes from `openStore(path)`.");
	});
	it("says nothing about a package in use, or one the text does not name", () => {
		expect(guide("Fix the ledgerly call", ['import { openStore } from "ledgerly";'])).toBeUndefined();
		expect(guide("Fix the total")).toBeUndefined();
	});
	it("speaks again about a new part of a package in use", () => {
		expect(guide("Add ledgerly.LedgerBook", ['import { openStore } from "ledgerly";'])!.names).toEqual(["LedgerBook"]);
	});
});

describe("Python", () => {
	const guide = (text: string, sources: string[] = [], done = none) => pythonGuide(path.join(root, "py"), text, sources, ["plot-kit"], done);
	it("reads the source and its documentation without importing it", async () => {
		const g = (await guide("Draw the totals with plot-kit as a BarChart"))!;
		expect(g.names).toEqual(["BarChart"]);
		expect(g.text).toContain("from plotkit 1.4");
		expect(g.text).toContain("BarChart(axis: Axis, *, title: str='')");
		expect(g.text).toContain("- `Axis` comes from `Axis.linear(top)`.");
		expect(g.text).toContain('chart = BarChart(Axis.linear(10))\nchart.save("a.svg")');
		expect(g.text).not.toContain("_draw");
	});
	it("reads the standard library too", async () => {
		expect((await guide("Use `import sched` with sched.scheduler"))!.text).toContain("def enter(delay, priority, action");
	});
	it("says nothing about a module in use, one that is not there, or none", async () => {
		expect(await guide("Fix the plot-kit call", ["from plotkit import BarChart"])).toBeUndefined();
		expect(await guide("import the missing rows")).toBeUndefined();
		expect(await guide("Fix the total")).toBeUndefined();
	});
	it("knows a project's dependencies from its files", () => {
		expect(requirementsIn({ "requirements.txt": "# a\nplot-kit>=1.2\nnumpy\n", "pyproject.toml": '[project]\nname = "x"\ndependencies = [\n  "rich>=13",\n  "httpx[http2]",\n]\n' })).toEqual(["plot-kit", "numpy", "rich", "httpx"]);
	});
});

describe("a dependency that was just added", () => {
	it("makes the list of classes out of date", () => {
		put("m/pom.xml", "<project/>");
		put("m/app/pom.xml", "<project/>");
		const before = buildStamp(path.join(root, "m"));
		expect(buildStamp(path.join(root, "m"))).toBe(before);
		utimesSync(path.join(root, "m/app/pom.xml"), new Date(), new Date(Date.now() + 5000));
		expect(buildStamp(path.join(root, "m"))).not.toBe(before);
	});
});
