/**
 * Initial facts (PLAN-026 phase 4, vscode-free): what the harness reads about the project before the model's
 * first turn, so the model's first job is the plan rather than reconnaissance.
 *
 * Measured nemotron adv-v7-r1: the first request held the task, IDE state and a planner sketch whose tasks were
 * "List project root" and "Search for ThreadEstimator.java"; turns 2–6 were list_files and read_file on files the
 * harness could have read for free. Every item here is measured (read or run at start-up), never inferred.
 *
 * Order: project guide (README build/run/usage only), file list, build facts, core files (whole while they fit,
 * signatures past the cap), tests as structure, input data, environment. The baseline check is run by the loop
 * through the verifier port and added there. Requirements are not repeated: Current state lists them every turn.
 */
import { csvRows, printedRowsFacts, xlsxRows } from "./outputFormat";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { javaDeclarations } from "../../context/ingest/signatureFacts";
import { methodsOf, stripComments } from "../../languages/java/javaSource";
import { workspaceFiles } from "./pathResolve";

export interface InitialFactsInput {
	root: string;
	/** The user's request, verbatim. */
	request: string;
	/** Workspace-relative paths the request says must stay unchanged. */
	protectedPaths?: readonly string[];
	/** Where the run happens, as the host knows it. */
	where?: string;
	/** The requirement id the checks example covers (the one about malformed rows, when there is one). */
	exampleCovers?: string;
	/** Total character budget for the whole block (core files take what the rest leaves). */
	maxChars?: number;
}

/** One core file as it appears in the facts block; the projection swaps `block` for a pointer once the file changes. */
export interface FactsFile {
	path: string;
	block: string;
}

export interface InitialFacts {
	/** The whole block, files included. */
	text: string;
	files: FactsFile[];
	/** The build/test command for the baseline check, when the project has one. */
	baselineCommand?: string;
	/** One task in task_replace's JSON with this project's values (see checkExample). */
	checkExample: string;
}

const MAX_CHARS = 40_000;
const MAX_LISTED = 200;
/** A data file at most this size is listed row by row, whole. */
const DATA_WHOLE_ROWS = 30;
const DATA_WHOLE_CHARS = 3000;
const TEXT_FILE = /\.(?:java|kt|kts|scala|groovy|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|swift|rb|php|c|h|cpp|hpp|xml|json|ya?ml|toml|properties|gradle|md|txt|csv|tsv|sql|sh|html|css)$/i;
const SOURCE_FILE = /\.(?:java|kt|scala|groovy|ts|tsx|js|jsx|mjs|cjs|py|go|rs|cs|swift)$/i;
const DATA_FILE = /\.(?:csv|tsv)$/i;
const BINARY_DATA = /\.(?:xlsx|xls|ods|parquet|pdf)$/i;
const LOCK_FILE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|go\.sum)$/;
const isTestPath = (p: string): boolean => /(^|\/)(test|tests|__tests__)\//.test(p) || /(Test|Tests|IT)\.java$|\.(?:test|spec)\.[jt]sx?$|(^|\/)test_[^/]+\.py$/.test(p);

const read = (root: string, rel: string): string | undefined => {
	try {
		const abs = path.join(root, rel);
		if (statSync(abs).size > 400_000) return undefined;
		return readFileSync(abs, "utf8");
	} catch {
		return undefined;
	}
};
const linesOf = (text: string): string[] => {
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines;
};
const stem = (p: string): string => path.basename(p).replace(/\.[^.]+$/, "");

/** Runs a command for a version or presence fact (never through a shell). `ok` is exit 0; `out` is stdout, or stderr
 *  when stdout is empty (`java -version` prints to stderr). Undefined when the program is missing. */
function run(cmd: string, args: string[], cwd: string): { ok: boolean; out: string } | undefined {
	const r = spawnSync(cmd, args, { cwd, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	if (r.error) return undefined;
	return { ok: r.status === 0, out: (r.stdout?.trim() || r.stderr?.trim()) ?? "" };
}
const probe = (cmd: string, args: string[], cwd: string): string | undefined => {
	const r = run(cmd, args, cwd);
	return r?.ok && r.out ? r.out : undefined;
};

/** README sections about building, running, testing and usage — never the whole file. Headings inside code
 *  fences (`# Build` as a shell comment) are not sections. */
export function readmeSections(text: string, cap = 1500): string | undefined {
	const sections: Array<{ heading: string; lines: string[] }> = [];
	let fenced = false;
	for (const line of text.split(/\r?\n/)) {
		if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
		const h = !fenced && /^#{1,4}\s+(.+)/.exec(line);
		if (h) sections.push({ heading: h[1]!, lines: [line] });
		else sections.at(-1)?.lines.push(line);
	}
	const kept = sections.filter((s) => /\b(build|run|running|usage|use|install|test|tests|testing|getting started|quick ?start|how to)\b/i.test(s.heading));
	const joined = kept.map((s) => s.lines.join("\n").trim()).join("\n\n");
	if (!joined) return undefined;
	return joined.length > cap ? `${joined.slice(0, cap)}\n[… README continues]` : joined;
}

/** The listing: path and line count per file, build output and locks excluded, collapsed per directory past the cap. */
export function fileListing(root: string, files: readonly string[]): string {
	const kept = files.filter((f) => !LOCK_FILE.test(f) && !/(^|\/)\.kronyx\//.test(f) && !/\.DS_Store$/.test(f));
	const describe = (f: string): string => {
		if (!TEXT_FILE.test(f)) return f;
		const text = read(root, f);
		return text === undefined ? f : `${f} (${linesOf(text).length} lines)`;
	};
	if (kept.length <= MAX_LISTED) return kept.map(describe).join("\n");
	const byDir = new Map<string, string[]>();
	for (const f of kept) {
		const d = path.posix.dirname(f);
		byDir.set(d, [...(byDir.get(d) ?? []), f]);
	}
	const lines: string[] = [];
	for (const [d, fs] of byDir) {
		if (lines.length >= MAX_LISTED) break;
		if (fs.length > 15) lines.push(`${d}/ (${fs.length} files)`);
		else lines.push(...fs.map(describe));
	}
	return `${lines.join("\n")}\n[${kept.length} files in all; directories with many files are collapsed]`;
}

/** Maven/npm/gradle facts: language level, dependencies with versions, test framework, plugins and the main class. */
export function buildFacts(root: string): { text?: string; command?: string } {
	const pom = read(root, "pom.xml");
	if (pom) {
		const props = new Map<string, string>();
		const propsBlock = /<properties>([\s\S]*?)<\/properties>/.exec(pom)?.[1] ?? "";
		for (const m of propsBlock.matchAll(/<([\w.-]+)>([^<]*)<\/\1>/g)) props.set(m[1]!, m[2]!.trim());
		const resolve = (v: string): string => v.replace(/\$\{([^}]+)\}/g, (_, k: string) => props.get(k) ?? `\${${k}}`);
		const deps = [...pom.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].map((m) => {
			const tag = (t: string) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(m[1]!)?.[1]?.trim();
			const scope = tag("scope");
			return `${tag("groupId")}:${tag("artifactId")}:${resolve(tag("version") ?? "(managed)")}${scope ? ` (${scope})` : ""}`;
		});
		const plugins = [...pom.matchAll(/<plugin>[\s\S]*?<artifactId>([^<]+)<\/artifactId>/g)].map((m) => m[1]!);
		const level = props.get("maven.compiler.release") ?? props.get("maven.compiler.source") ?? /<release>([^<]+)<\/release>/.exec(pom)?.[1];
		const junit = deps.find((d) => /junit-jupiter/.test(d)) ? "JUnit 5 (org.junit.jupiter)" : deps.find((d) => /^junit:junit/.test(d)) ? "JUnit 4" : undefined;
		const main = props.get("exec.mainClass");
		const wrapper = existsSync(path.join(root, "mvnw"));
		const lines = [
			`Maven project${wrapper ? " (./mvnw wrapper present)" : ""}.${level ? ` Java release ${level}.` : ""}`,
			...(deps.length ? [`Dependencies: ${deps.join(", ")}`] : []),
			...(junit ? [`Tests: ${junit}, run by \`mvn test\` (surefire).`] : []),
			`Plugins declared: ${plugins.length ? plugins.join(", ") : "none (Maven defaults only; exec:java is not configured as a plugin, though exec.mainClass may be set)"}.`,
			...(main ? [`exec.mainClass: ${main}`] : []),
		];
		return { text: lines.join("\n"), command: `${wrapper ? "./mvnw" : "mvn"} -q test` };
	}
	const pkg = read(root, "package.json");
	if (pkg) {
		try {
			const j = JSON.parse(pkg) as { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; type?: string };
			const deps = Object.entries({ ...j.dependencies, ...j.devDependencies }).map(([k, v]) => `${k}@${v}`);
			const scripts = Object.entries(j.scripts ?? {}).map(([k, v]) => `${k}: ${v}`);
			return {
				text: [`Node project${j.type ? ` (type: ${j.type})` : ""}.`, ...(scripts.length ? [`Scripts: ${scripts.join("; ")}`] : []), ...(deps.length ? [`Dependencies: ${deps.slice(0, 40).join(", ")}`] : [])].join("\n"),
				...(j.scripts?.test ? { command: "npm test" } : {}),
			};
		} catch {
			return {};
		}
	}
	const gradle = read(root, "build.gradle") ?? read(root, "build.gradle.kts");
	if (gradle) {
		const deps = [...gradle.matchAll(/^\s*(implementation|api|testImplementation|testRuntimeOnly)\s*\(?\s*["']([^"']+)["']/gm)].map((m) => `${m[2]} (${m[1]})`);
		const wrapper = existsSync(path.join(root, "gradlew"));
		return { text: [`Gradle project${wrapper ? " (./gradlew wrapper present)" : ""}.`, ...(deps.length ? [`Dependencies: ${deps.join(", ")}`] : [])].join("\n"), command: `${wrapper ? "./gradlew" : "gradle"} test` };
	}
	return {};
}

/** Identifiers the request names: `Foo`, `Foo.BAR`, `foo.csv`, `ExcelReader`. */
function requestNames(request: string): Set<string> {
	const names = new Set<string>();
	for (const m of request.matchAll(/[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*/g)) {
		for (const part of m[0].split(".")) if (part.length >= 3) names.add(part);
		names.add(m[0]);
	}
	return names;
}

/** Core files: the files the request names, protected files, the entry point, and their one-hop in-project references. */
export function coreFiles(root: string, files: readonly string[], request: string, protectedPaths: readonly string[] = []): string[] {
	const sources = files.filter((f) => SOURCE_FILE.test(f));
	const names = requestNames(request);
	const chosen: string[] = [];
	const add = (f: string) => {
		if (!chosen.includes(f)) chosen.push(f);
	};
	for (const f of sources) if (names.has(stem(f)) || names.has(path.basename(f))) add(f);
	for (const p of protectedPaths) if (files.includes(p)) add(p);
	for (const f of sources) {
		if (isTestPath(f)) continue;
		const text = read(root, f);
		if (text && /\bstatic\s+void\s+main\s*\(|^if __name__ == ["']__main__["']/m.test(text)) add(f);
	}
	// One hop: project files whose type name the chosen production files use.
	const direct = [...chosen];
	for (const f of direct) {
		const text = read(root, f);
		if (!text) continue;
		const code = f.endsWith(".java") ? stripComments(text) : text;
		for (const other of sources) {
			if (other === f || chosen.includes(other) || isTestPath(other)) continue;
			if (new RegExp(`\\b${stem(other).replace(/[$]/g, "\\$")}\\b`).test(code)) add(other);
		}
	}
	return chosen;
}

/** A file block in read_file's own format, so the model treats it as a read. */
function wholeBlock(rel: string, text: string, label: string): string {
	const lines = linesOf(text);
	const width = String(lines.length).length;
	const body = lines.map((l, i) => `${String(i + 1).padStart(width)}| ${l}`).join("\n");
	return `${rel} (lines 1-${lines.length} of ${lines.length})${label}:\n${body}`;
}
function signatureBlock(rel: string, text: string, label: string): string {
	const lines = linesOf(text);
	const decls = rel.endsWith(".java") ? javaDeclarations(lines).map((d) => `  ${d.text}`) : lines.filter((l) => /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|def|interface|type)\b/.test(l)).map((l) => `  ${l.trim()}`);
	return `${rel} (${lines.length} lines; signatures only — read_file for the text)${label}:\n${decls.slice(0, 30).join("\n") || "  (no declarations found)"}`;
}

/** Tests as structure: per test file its package, @Test names and helper signatures, so test checks can name real tests. */
export function testStructure(root: string, files: readonly string[]): string | undefined {
	const tests = files.filter((f) => isTestPath(f) && SOURCE_FILE.test(f));
	if (!tests.length) return undefined;
	const blocks: string[] = [];
	for (const f of tests.slice(0, 12)) {
		const text = read(root, f);
		if (!text) continue;
		if (f.endsWith(".java")) {
			const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
			const methods = methodsOf(text);
			const named = methods.filter((m) => m.test).map((m) => m.name);
			// Test-ness by the parsed method (an inline `@Test void a() {}` line would otherwise mark the next declaration).
			const helpers = javaDeclarations(linesOf(text)).filter((d) => !named.includes(d.name)).map((d) => `${d.text}${d.visibility === "private" ? " [private to this class]" : ""}`);
			blocks.push(`${f}${pkg ? ` (package ${pkg})` : ""}: tests ${named.length ? named.join(", ") : "(none)"}${helpers.length ? `; helpers: ${helpers.join("; ")}` : ""}`);
		} else {
			const named = [...text.matchAll(/\b(?:it|test)\(\s*["'`]([^"'`]+)/g)].map((m) => m[1]!).slice(0, 20);
			blocks.push(`${f}: tests ${named.length ? named.map((n) => `"${n}"`).join(", ") : "(none found)"}`);
		}
	}
	const dir = tests[0]!.includes("src/test/java/") ? tests[0]!.slice(0, tests[0]!.lastIndexOf("/") + 1) : undefined;
	return `${blocks.join("\n")}${dir ? `\nNew tests in the same package go in ${dir}.` : ""}`;
}

/** What a must-stay-unchanged Java class gives other classes: its public constructors and methods, and, when none
 *  of them returns anything while the class prints, where its output goes. Measured nemotron adv-v10-plan-r5: the
 *  model needed ExcelReader's rows, found only after writing that read() returns nothing, and left 38 lines of
 *  deliberation and a `return emptyList(); // placeholder` — the facts showed the file but never said this. */
export function protectedApiFacts(root: string, protectedPaths: readonly string[]): string | undefined {
	const out: string[] = [];
	for (const f of protectedPaths) {
		if (!f.endsWith(".java")) continue;
		const text = read(root, f);
		if (!text) continue;
		const lines = linesOf(text);
		const cls = stem(f);
		const pub = javaDeclarations(lines).filter((d) => d.visibility === "public");
		if (!pub.length) continue;
		const sig = (d: { text: string }) => d.text.replace(/^(?:(?:public|static|final|synchronized)\s+)+/, "");
		const isCtor = (d: { text: string; name: string }) => d.name === cls && !new RegExp(`\\S\\s+${cls}\\s*\\(`).test(sig(d));
		const methods = pub.filter((d) => !isCtor(d));
		const ctors = pub.filter(isCtor);
		const surface = [...ctors.map((d) => `new ${sig(d)}`), ...methods.map(sig)].join("; ");
		const returnsNothing = methods.length > 0 && methods.every((d) => /^void\s/.test(sig(d)) || d.name === "main");
		const prints = lines.map((l, i) => ({ l: l.trim(), n: i + 1 })).filter(({ l }) => /\bSystem\.(?:out|err)\.print(?:ln|f)?\s*\(/.test(l))
			.sort((a, b) => Number(/System\.err/.test(a.l)) - Number(/System\.err/.test(b.l)));
		let line = `${cls} (${f}, must stay unchanged) — what other classes can call: ${surface}.`;
		if (returnsNothing && prints.length) {
			line += ` None of these returns data: ${methods.filter((d) => d.name !== "main").map((d) => `${d.name}()`).join(", ")} print${methods.length === 1 ? "s" : ""} it, at ${prints.slice(0, 3).map(({ l, n }) => `line ${n}: \`${l.length > 120 ? `${l.slice(0, 117)}…` : l}\``).join("; ")}. Code that needs those values from ${cls} gets them from that output: capture System.out around the call and parse each printed line.${captureExample(cls, methods.find((d) => d.name !== "main"), ctors, sig)}`;
		}
		out.push(line);
	}
	return out.length ? out.join("\n") : undefined;
}

/** A few lines that get a printing method's rows as strings (nemotron adv-v10-plan-r15: the fact said "the plan's step
 *  says how", no step did, and the model quoted that sentence three times while going round in circles). */
function captureExample(cls: string, method: { name: string; text: string } | undefined, ctors: ReadonlyArray<{ text: string }>, sig: (d: { text: string }) => string): string {
	if (!method) return "";
	const s = sig(method);
	const params = /\(([^)]*)\)/.exec(s)?.[1]?.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean) ?? [];
	const isStatic = /\bstatic\b/.test(method.text);
	const noArgCtor = !ctors.length || ctors.some((c) => /\(\s*\)/.test(sig(c)));
	const ctorArgs = /\(([^)]*)\)/.exec(sig(ctors[0] ?? { text: "()" }))?.[1]?.split(",").map((p) => p.trim().split(/\s+/).pop()!).filter(Boolean) ?? [];
	const target = isStatic ? cls : noArgCtor ? `new ${cls}()` : `new ${cls}(${ctorArgs.join(", ")})`;
	const throwsClause = /\bthrows\s+([\w., ]+)/.exec(s)?.[1]?.trim();
	return ` For example:
\`\`\`java
java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
java.io.PrintStream old = System.out;
System.setOut(new java.io.PrintStream(buf, true));
try {
    ${target}.${method.name}(${params.join(", ")});
} finally {
    System.setOut(old);
}
for (String row : buf.toString().split("\\\\R")) {
    if (row.isBlank()) continue;
    // one row, printed as shown in "How rows print today"
}
\`\`\`${throwsClause ? `\n${method.name} throws ${throwsClause}: declare it on the calling method or catch it there.` : ""}`;
}

/** Shape class of one field value: what kind of thing it is, so the odd row in a column stands out. */
function shape(v: string): string {
	const s = v.trim();
	if (!s) return "empty";
	// A bare number in a size column is a byte count, so numbers and sizes are one class.
	if (/^-?\d+(?:\.\d+)?\s*(?:[KMGTP]i?B|B|bytes?)?$/i.test(s)) return "quantity";
	if (/^https?:\/\//.test(s)) return "url";
	return "text";
}

/** CSV/TSV facts: header, first rows, and every row that breaks the file's own pattern (field count, a column's
 *  value shape, a repeated first column). Binary spreadsheets are named, never read as bytes. */
export function dataFacts(root: string, files: readonly string[], request: string): string | undefined {
	return scanData(root, files, request).text;
}

/** A data row whose value breaks its column's shape: what a run check for "malformed rows are skipped" runs on. */
export interface MalformedRow {
	file: string;
	line: number;
	value: string;
}

function scanData(root: string, files: readonly string[], request: string): { text?: string; malformed?: MalformedRow; copies?: FactsFile[] } {
	let malformed: MalformedRow | undefined;
	const copies: FactsFile[] = [];
	const names = requestNames(request);
	const data = files.filter((f) => DATA_FILE.test(f) || BINARY_DATA.test(f));
	const relevant = data.filter((f) => names.has(path.basename(f)) || !f.includes("/") || /(^|\/)(data|fixtures?|samples?|input)\//.test(f)).slice(0, 8);
	if (!relevant.length) return {};
	const blocks: string[] = [];
	/** First column value → where it first appeared, across the files in listing order. */
	const firstSeen = new Map<string, string>();
	for (const f of relevant) {
		if (BINARY_DATA.test(f)) {
			blocks.push(`${f}: binary spreadsheet — read it through the project's reader, not as text.`);
			continue;
		}
		const text = read(root, f);
		if (text === undefined) continue;
		const sep = f.endsWith(".tsv") ? "\t" : ",";
		const rows = linesOf(text);
		if (!rows.length) {
			blocks.push(`${f}: empty`);
			continue;
		}
		const header = rows[0]!.split(sep);
		const body = rows.slice(1);
		const fields = body.map((r) => r.split(sep));
		const majority = header.map((_, c) => {
			const counts = new Map<string, number>();
			for (const r of fields) if (r.length === header.length) counts.set(shape(r[c] ?? ""), (counts.get(shape(r[c] ?? "")) ?? 0) + 1);
			return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
		});
		const odd: string[] = [];
		const seen = new Map<string, number>();
		fields.forEach((r, i) => {
			const line = i + 2;
			const why: string[] = [];
			if (r.length !== header.length) why.push(`${r.length} fields, header has ${header.length}`);
			else header.forEach((h, c) => {
				const sh = shape(r[c] ?? "");
				if (majority[c] && sh !== majority[c] && body.length >= 3) malformed ??= { file: f, line, value: (r[c] ?? "").trim() };
				if (majority[c] && sh !== majority[c] && body.length >= 3) why.push(`${h.trim()} "${r[c]}" is ${sh}, the column ${majority[c] === "quantity" ? "holds quantities" : `is ${majority[c]}`}`);
			});
			const key = (r[0] ?? "").trim();
			if (key && seen.has(key)) why.push(`${header[0]?.trim()} repeats line ${seen.get(key)}`);
			else if (key && firstSeen.has(key)) why.push(`${header[0]?.trim()} also in ${firstSeen.get(key)}`);
			if (key && !seen.has(key)) seen.set(key, line);
			if (key && !firstSeen.has(key)) firstSeen.set(key, `${f} line ${line}`);
			if (why.length && odd.length < 8) odd.push(`  line ${line}: ${body[i]} — ${why.join("; ")}`);
		});
		// A small file is shown whole: a sample of it reads as partial, and the model reads the file to see the rest
		// (nemotron adv-v10-plan-r4: "4 data rows" with three listed, then read_file of every CSV).
		const whole = body.length <= DATA_WHOLE_ROWS && body.join("\n").length <= DATA_WHOLE_CHARS;
		const pattern = odd.length ? `\n  rows that break the pattern:\n${odd.join("\n")}` : "";
		if (whole) {
			// In read_file's own format, so it reads as the file and a read of it can be answered from here.
			const copy = wholeBlock(f, text, `, ${body.length} data rows`);
			copies.push({ path: f, block: copy });
			blocks.push(`${copy}${pattern}`);
		} else {
			blocks.push(`${f} (${body.length} data rows): header ${rows[0]}\n${body.slice(0, 3).map((r, i) => `  line ${i + 2}: ${r}`).join("\n")}\n  … ${body.length - 3} more rows (read_file for all of them)${pattern}`);
		}
	}
	return { text: blocks.join("\n"), ...(malformed ? { malformed } : {}), ...(copies.length ? { copies } : {}) };
}

/** The project's main class, fully qualified: exec.mainClass, else the entry point's package and name. */
export function mainClass(root: string, files: readonly string[]): string | undefined {
	const pom = read(root, "pom.xml");
	const declared = pom && /<exec\.mainClass>([^<]+)<\/exec\.mainClass>/.exec(pom)?.[1]?.trim();
	if (declared) return declared;
	for (const f of files) {
		if (!f.endsWith(".java") || isTestPath(f)) continue;
		const text = read(root, f);
		if (!text || !/\bstatic\s+void\s+main\s*\(/.test(text)) continue;
		const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
		return pkg ? `${pkg}.${stem(f)}` : stem(f);
	}
	return undefined;
}

/** The input the program reads when it is given no arguments: a data-file string literal in the production sources,
 *  preferring one on a line naming a default (`DEFAULT_INPUT = "src/main/resources/tech_debt.xlsx"`). nemotron
 *  adv-v10-plan-r12 planned a no-argument run expecting a repos.csv row; that run reads tech_debt.xlsx, which is not
 *  even in the workspace. */
export function defaultInput(root: string, files: readonly string[]): { path: string; exists: boolean; file: string; line: number } | undefined {
	const found: Array<{ path: string; file: string; line: number; named: boolean }> = [];
	for (const f of files) {
		if (!f.endsWith(".java") || isTestPath(f)) continue;
		const lines = (read(root, f) ?? "").split("\n");
		lines.forEach((l, i) => {
			if (/^\s*(?:\/\/|\*)/.test(l)) return;
			for (const m of l.matchAll(/"([^"\s]+\.(?:xlsx|xls|csv|tsv|json))"/gi)) found.push({ path: m[1]!, file: f, line: i + 1, named: /default/i.test(l) });
		});
	}
	const pick = found.find((x) => x.named) ?? (new Set(found.map((x) => x.path)).size === 1 ? found[0] : undefined);
	if (!pick) return undefined;
	return { path: pick.path, file: pick.file, line: pick.line, exists: existsSync(path.join(root, pick.path)) };
}

/** Whether a command runs the program with no arguments of its own (only output redirections after the main class). */
export function runsWithoutArgs(command: string, main: string): boolean {
	const at = command.lastIndexOf(main);
	if (at < 0) return false;
	return command.slice(at + main.length).replace(/\s*\d?>&?\d?\s*\S*|\s*\|.*$/g, "").trim() === "";
}

/** How to run a Maven project's program with its dependencies on the classpath (exec:java is not declared in most
 *  poms, and `java -cp target/classes` alone misses the dependencies). Arguments go at the end. */
export function runProgramCommand(root: string, files: readonly string[]): string | undefined {
	if (!existsSync(path.join(root, "pom.xml"))) return undefined;
	const main = mainClass(root, files);
	if (!main) return undefined;
	const mvn = existsSync(path.join(root, "mvnw")) ? "./mvnw" : "mvn";
	const sep = process.platform === "win32" ? ";" : ":";
	return `${mvn} -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt && java -cp "target/classes${sep}$(cat target/cp.txt)" ${main}`;
}

/** One whole task in task_replace's JSON with real project values, so the shape of `covers` and `checks` is shown, not
 *  described. Measured nemotron adv-v8-r1: three plans carried covers but never the checks field, which the plan request
 *  and the refusals described only in prose. */
export function checkExample(root: string, files: readonly string[], request: string, covers = "r1"): string {
	const run = runProgramCommand(root, files);
	const bad = scanData(root, files, request).malformed;
	const tests = files.filter((f) => isTestPath(f) && f.endsWith(".java"));
	const testDir = tests[0] ? tests[0].slice(0, tests[0].lastIndexOf("/") + 1) : "src/test/java/";
	const main = run ? mainClass(root, files) : undefined;
	const testClass = `${main ? main.split(".").pop() : "Main"}Test`;
	const runCheck = run && bad
		? { kind: "run", command: `${run} ${bad.file}`, expect: [bad.value] }
		: { kind: "run", command: run ? `${run} <input>` : "<command that runs the program on an input>", expect: ["<text the output must contain>"] };
	const task = {
		id: "t1",
		title: bad ? "Skip rows whose size cannot be parsed" : "Deliver one requirement",
		covers: [covers],
		checks: [runCheck, { kind: "test", file: `${testDir}${testClass}.java`, name: `${testClass}#skipsMalformedRow` }],
		acceptance: { kind: "command", command: existsSync(path.join(root, "pom.xml")) ? "mvn -q test" : "<test command>" },
		steps: [{ id: "s1", text: `Edit ${main ? `${main.split(".").pop()}.java` : "the source"} to do it` }],
	};
	return JSON.stringify(task);
}

/** About 10–15 lines of environment, measured by running commands (a Mac may have GNU tools installed). */
export function environmentFacts(root: string, where?: string, javaProject = false, deps: readonly string[] = []): string {
	const lines: string[] = [];
	lines.push(`Runs on: ${where ?? "the user's machine"}; ${os.platform()} ${os.release()} (${os.arch()}).`);
	const shell = process.env.SHELL ? path.basename(process.env.SHELL) : process.platform === "win32" ? "PowerShell/cmd" : "sh";
	lines.push(`Shell: ${shell}. Workspace: ${root}`);
	const tools: string[] = [];
	const java = probe("java", ["-version"], root)?.split("\n")[0];
	if (java) tools.push(java);
	if (javaProject) {
		const mvn = probe("mvn", ["-v"], root)?.split("\n")[0];
		if (mvn) tools.push(mvn.replace(/\s*\(.*\)\s*$/, ""));
	}
	const node = probe("node", ["-v"], root);
	if (node) tools.push(`node ${node}`);
	const py = probe("python3", ["--version"], root);
	if (py) tools.push(py);
	if (tools.length) lines.push(`Tools: ${tools.join("; ")}.`);
	const absent: string[] = [];
	if (os.platform() !== "win32") {
		const sedVersion = run("sed", ["--version"], root)?.out ?? "";
		if (!/GNU/.test(sedVersion)) absent.push("sed is BSD sed (`sed -i` needs an argument: `sed -i ''`; no `--version`)");
		if (probe("which", ["timeout"], root) === undefined) absent.push("no `timeout` command");
		if (probe("which", ["python"], root) === undefined && py) absent.push("`python` is missing; use `python3`");
	}
	if (absent.length) lines.push(`Differences: ${absent.join("; ")}.`);
	if (javaProject) {
		const repo = path.join(os.homedir(), ".m2", "repository");
		const resolved = deps.filter((d) => {
			const [g, a, v] = d.split(":");
			return !!g && !!a && !!v && !v.startsWith("${") && existsSync(path.join(repo, ...g.split("."), a, v.replace(/\s.*$/, "")));
		});
		if (deps.length) lines.push(resolved.length === deps.length ? `Dependencies: all ${deps.length} are in the local ~/.m2, so the build works offline.` : `Dependencies: ${resolved.length} of ${deps.length} are in the local ~/.m2; the rest need a download.`);
	}
	if (!process.env.DISPLAY && os.platform() === "linux") lines.push("No display: GUI code needs a headless mode (for Qt, QT_QPA_PLATFORM=offscreen).");
	return lines.join("\n");
}

/** Java sources whose row printf the harness reads: the unchanged files first, then the other production sources. */
export function rowFormatSources(files: readonly string[], protectedPaths: readonly string[]): string[] {
	return [...protectedPaths, ...files.filter((f) => f.endsWith(".java") && !isTestPath(f) && !protectedPaths.includes(f))];
}

/** CSV inputs the request names, or that sit at the workspace root. */
export function requestDataFiles(files: readonly string[], request: string): string[] {
	const names = requestNames(request);
	return files.filter((f) => /\.csv$/i.test(f) && (names.has(path.basename(f)) || !f.includes("/")));
}

/** Everything but the baseline, within the cap. Undefined when the root holds no files (cloud hosts without a local workspace). */
export function gatherInitialFacts(input: InitialFactsInput): InitialFacts | undefined {
	const { root, request } = input;
	if (!root || !existsSync(root)) return undefined;
	const files = workspaceFiles(root);
	if (!files.length) return undefined;
	const max = input.maxChars ?? MAX_CHARS;
	const sections: string[] = [];
	const readme = read(root, "README.md");
	const guide = readme ? readmeSections(readme) : undefined;
	if (guide) sections.push(`README (build, run and usage sections):\n${guide}`);
	sections.push(`Files:\n${fileListing(root, files)}`);
	const build = buildFacts(root);
	const run = runProgramCommand(root, files);
	const fallback = run ? defaultInput(root, files) : undefined;
	// Its rows, when the harness can read it (csv, or the first sheet of an xlsx), so a no-argument check is planned on facts.
	const fallbackRows = fallback?.exists ? (/\.csv$/i.test(fallback.path) ? csvRows(root, [fallback.path])[0] : /\.xlsx$/i.test(fallback.path) ? xlsxRows(root, fallback.path) : undefined) : undefined;
	const rowsText = fallbackRows && fallbackRows.rows.length <= 30 ? `; its rows (${fallbackRows.header.join(",")}):\n${fallbackRows.rows.map((r) => `  line ${r.line}: ${fallbackRows.header.map((h) => r.values[h.toLowerCase()] ?? "").join(",")}`).join("\n")}` : "";
	const noArgs = fallback ? `\nWith no arguments the program reads \`${fallback.path}\` (${path.basename(fallback.file)} line ${fallback.line})${fallback.exists ? rowsText || "." : ", which is not in the workspace: a run with no arguments prints no rows."}` : "";
	if (build.text) sections.push(`Build:\n${build.text}${run ? `\nRun the program with its dependencies: \`${run} <args>\`` : ""}${noArgs}`);
	const tests = testStructure(root, files);
	if (tests) sections.push(`Tests:\n${tests}`);
	const scanned = scanData(root, files, request);
	if (scanned.text) sections.push(`Input data:\n${scanned.text}`);
	const api = protectedApiFacts(root, input.protectedPaths ?? []);
	if (api) sections.push(`Files that must stay unchanged:\n${api}`);
	// The rows exactly as the existing code prints them, so a plan's expected output is a fact (nemotron r7 expected
	// "512KB" and the literal "[reponame]" where ExcelReader prints "[alpha](…),alpha,512.00 KB").
	const printed = printedRowsFacts(root, rowFormatSources(files, input.protectedPaths ?? []), requestDataFiles(files, request));
	if (printed) sections.push(`How rows print today:\n${printed}`);
	const pomDeps = build.text ? (/^Dependencies: (.+)$/m.exec(build.text)?.[1] ?? "").split(", ").filter(Boolean).map((d) => d.replace(/\s\(.*\)$/, "")) : [];
	sections.push(`Environment:\n${environmentFacts(root, input.where, existsSync(path.join(root, "pom.xml")), pomDeps)}`);
	// Core files take what the rest leaves: whole while they fit, then signatures.
	const protectedSet = new Set(input.protectedPaths ?? []);
	const used = sections.join("\n\n").length;
	let left = Math.max(4000, max - used);
	const factsFiles: FactsFile[] = [];
	const core = coreFiles(root, files, request, [...protectedSet]);
	for (const f of core) {
		const text = read(root, f);
		if (text === undefined) continue;
		const label = protectedSet.has(f) ? " — must stay unchanged; shown so its API is known" : "";
		let block = wholeBlock(f, text, label);
		if (block.length > left) block = signatureBlock(f, text, label);
		if (block.length > left) continue;
		left -= block.length;
		factsFiles.push({ path: f, block });
	}
	// Then what the plan's checks are written against, whole or not at all (the Tests and Build sections above
	// already carry their structure): the core files' own tests and the build file. Measured nemotron adv-v10-plan-r4:
	// with these only summarized, the model's first turn read ExcelReaderTest.java and pom.xml.
	const coreStems = new Set(core.map(stem));
	const supporting = [
		...files.filter((f) => isTestPath(f) && SOURCE_FILE.test(f) && coreStems.has(stem(f).replace(/(?:Tests?|IT)$|^test_|\.(?:test|spec)$/g, ""))),
		...["pom.xml", "build.gradle", "build.gradle.kts", "package.json"].filter((f) => files.includes(f)),
	];
	for (const f of supporting) {
		if (factsFiles.some((x) => x.path === f)) continue;
		const text = read(root, f);
		if (text === undefined) continue;
		const block = wholeBlock(f, text, "");
		if (block.length > left) continue;
		left -= block.length;
		factsFiles.push({ path: f, block });
	}
	const head = "Project facts, read by the harness before your first turn (current as of run start; a file's copy here is replaced by a pointer once it changes):";
	const coreSection = factsFiles.length ? `Core files:\n${factsFiles.map((f) => f.block).join("\n\n")}` : "";
	const text = [head, ...sections.slice(0, -1), ...(coreSection ? [coreSection] : []), sections.at(-1)!].join("\n\n");
	return { text, files: [...factsFiles, ...(scanned.copies ?? [])], checkExample: checkExample(root, files, request, input.exampleCovers), ...(build.command ? { baselineCommand: build.command } : {}) };
}
