/**
 * Classpath facts (vscode-free). Ground truth about the project's real
 * dependencies, read from the build tool and the class files themselves — the
 * harness owns facts, so the model never has to guess an API shape from memory.
 *
 * `mvn dependency:build-classpath` (offline, into the OS
 * temp dir so the workspace is untouched) gives the resolved classpath (Gradle is asked through a script of its own, gradle.ts); each
 * jar's class list (`unzip -Z1`) gives the names; `javap -public` gives the
 * signatures. Everything is time-boxed and cached per workspace; any failure
 * resolves to "no facts", never an error.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gradleClasspath, isGradle } from "./gradle";

export interface ClasspathIndex {
	/** Every public-candidate class in the classpath, dotted fqcn (nested classes too: Outer.Inner) → jar path. */
	classes: Map<string, string>;
	/** Dotted fqcn → the binary name javap needs (Outer$Inner), for nested classes. */
	binaryNames: Map<string, string>;
	/** simple name → fqcns that carry it. */
	bySimple: Map<string, string[]>;
	classpath: string;
	/** Every jar was listed: only then can "no dependency has class X" be said. */
	complete?: boolean;
}

const MAVEN_TIMEOUT_MS = 120_000;
const UNZIP_TIMEOUT_MS = 20_000;
const JAVAP_TIMEOUT_MS = 15_000;
const SIG_LINES_PER_CLASS = 14;

const run = promisify(execFile);
/** Async on purpose: this runs inside the IDE extension host, which must never block on Maven. */
const exec = async (cmd: string, args: string[], opts: { cwd?: string; timeout: number; maxBuffer?: number }): Promise<string> => {
	const { stdout } = await run(cmd, args, { encoding: "utf8", ...opts });
	return stdout;
};

interface CachedIndex { stamp: string; index: Promise<ClasspathIndex | undefined>; failedAt?: number }
const indexCache = new Map<string, CachedIndex>();
const RETRY_MS = 30_000;

/** Pure: class-file entries of a jar listing → binary class names. Named nested classes are kept
 *  (Outer$Inner — measured 2026-12-16: XSSFSheetXMLHandler$SheetContentsHandler was exactly the missing
 *  fact, and skipping every "$" class hid it); anonymous ones (Outer$1) are not. */
export function classEntriesToFqcns(listing: string): string[] {
	const out: string[] = [];
	for (const line of listing.split("\n")) {
		const e = line.trim();
		if (!e.endsWith(".class") || /\$\d/.test(e) || e.endsWith("module-info.class") || e.endsWith("package-info.class")) continue;
		if (!e.startsWith("META-INF/") && !e.startsWith("BOOT-INF/") && !e.startsWith("WEB-INF/")) out.push(e.slice(0, -".class".length).replace(/\//g, "."));
	}
	return out;
}

/** Pure: identifiers in prose that are shaped like class names — CamelCase with 2+ capitals and a
 *  lowercase letter (XSSFReader, OPCPackage, SharedStrings). Plain capitalised words and bare acronyms
 *  never count: measured 2026-12-16, once nested classes were indexed, the task's "Use"/"Add"/"API"
 *  resolved to xmlbeans …Attribute.Use, commons-math …Add and apiguardian.API. */
export function classLikeIdentifiers(text: string): string[] {
	return [...new Set((text.match(/\b[A-Z][A-Za-z0-9_]{2,}\b/g) ?? []).filter((w) => /[a-z]/.test(w) && (w.match(/[A-Z]/g) ?? []).length >= 2))];
}

/** Pure: fully-qualified names of imports in a source snippet (static imports resolved to their owner class). */
export function importedFqcns(text: string): string[] {
	const out = new Set<string>();
	for (const m of text.matchAll(/^\s*import\s+(static\s+)?([\w.]+)\s*;/gm)) {
		const name = m[2]!;
		const parts = name.split(".");
		// Static member imports point at a member: keep the owning class.
		const idx = m[1] ? parts.findIndex((p) => /^[A-Z]/.test(p)) : parts.length - 1;
		if (idx >= 0 && /^[A-Z]/.test(parts[idx]!)) out.add(parts.slice(0, idx + 1).join("."));
	}
	return [...out];
}

async function resolveClasspath(root: string): Promise<string | undefined> {
	if (!existsSync(path.join(root, "pom.xml"))) return isGradle(root) ? gradleClasspath(root, MAVEN_TIMEOUT_MS) : undefined;
	// Unique per call: concurrent resolutions of the same project (two runs, or parallel test workers) must
	// never share — and delete — each other's output file.
	const out = path.join(tmpdir(), `kronyx-cp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.txt`);
	try {
		await exec("mvn", ["-q", "-o", "dependency:build-classpath", `-Dmdep.outputFile=${out}`], { cwd: root, timeout: MAVEN_TIMEOUT_MS });
		return readFileSync(out, "utf8").trim() || undefined;
	} catch {
		return undefined;
	} finally {
		try {
			if (existsSync(out)) unlinkSync(out);
		} catch {
			/* temp file — best effort */
		}
	}
}

/** Index the project's classpath (cached per root until its build files change, one in-flight build shared by concurrent callers). Undefined when the project has neither build tool or resolution fails. */
export function classpathIndex(root: string): Promise<ClasspathIndex | undefined> {
	const stamp = buildStamp(root);
	const known = indexCache.get(root);
	if (known && known.stamp === stamp && !(known.failedAt && Date.now() - known.failedAt > RETRY_MS)) return known.index;
	const entry: CachedIndex = { stamp, index: buildIndex(root) };
	indexCache.set(root, entry);
	// A dependency added a moment ago is not downloaded yet: a failure is asked again.
	void entry.index.then((i) => { if (!i) entry.failedAt = Date.now(); }, () => { entry.failedAt = Date.now(); });
	return entry.index;
}

/** When the files that name the dependencies were last changed: an index from before a change does not have what was added. */
export function buildStamp(root: string): string {
	const names = ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle/libs.versions.toml", "gradle.lockfile"];
	let dirs: string[] = [];
	try { dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".") && !/^(?:node_modules|target|build|src)$/.test(d.name)).map((d) => d.name); } catch { /* no such folder */ }
	return ["", ...dirs].flatMap((d) => (d ? names.slice(0, 3) : names).map((n) => path.join(d, n))).flatMap((f) => { try { return [`${f}:${statSync(path.join(root, f)).mtimeMs}`]; } catch { return []; } }).join(" ");
}

async function buildIndex(root: string): Promise<ClasspathIndex | undefined> {
	const classpath = await resolveClasspath(root);
	if (!classpath) return undefined;
	const classes = new Map<string, string>();
	const binaryNames = new Map<string, string>();
	const started = Date.now();
	let complete = true;
	for (const jar of classpath.split(path.delimiter)) {
		if (!jar.endsWith(".jar") || !existsSync(jar)) continue;
		if (Date.now() - started > UNZIP_TIMEOUT_MS) {
			complete = false;
			break;
		}
		try {
			const listing = await exec("unzip", ["-Z1", jar], { timeout: UNZIP_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
			for (const binary of classEntriesToFqcns(listing)) {
				const dotted = binary.replace(/\$/g, ".");
				if (classes.has(dotted)) continue;
				classes.set(dotted, jar);
				if (dotted !== binary) binaryNames.set(dotted, binary);
			}
		} catch {
			/* unreadable jar — skip */
			complete = false;
		}
	}
	const bySimple = new Map<string, string[]>();
	for (const fq of classes.keys()) {
		const simple = fq.slice(fq.lastIndexOf(".") + 1);
		const list = bySimple.get(simple);
		if (list) list.push(fq);
		else bySimple.set(simple, [fq]);
	}
	return { classes, binaryNames, bySimple, classpath, complete };
}

/** The member a javap signature line declares: method/constructor name before "(", else the field name.
 *  Constructors are named by their class's simple name. */
export function memberName(line: string): string {
	const head = line.split("(")[0]!.replace(/\s+throws\s.*$/, "").replace(/;$/, "").trim();
	const last = head.split(/\s+/).pop() ?? "";
	return last.slice(last.lastIndexOf(".") + 1);
}

export const camelTokens = (name: string): string[] =>
	name
		.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|_/)
		.map((t) => t.toLowerCase().replace(/s$/, ""))
		.filter(Boolean);

/** How close a member name is to a name the model wrote: shared camel tokens (stemmed) dominate,
 *  common prefix breaks ties. getPartsByPath → getPartsByName / getPartsByContentType / getPart score
 *  high; open/create/flush score zero. */
export function memberSimilarity(member: string, wanted: string): number {
	if (!member || !wanted) return 0;
	if (member === wanted) return 100;
	const a = camelTokens(member);
	const b = new Set(camelTokens(wanted));
	const shared = a.filter((t) => b.has(t)).length;
	let prefix = 0;
	while (prefix < member.length && prefix < wanted.length && member[prefix]!.toLowerCase() === wanted[prefix]!.toLowerCase()) prefix++;
	const score = 3 * shared + Math.floor(prefix / 3);
	// A shared lone verb ("get") with no other overlap is noise, not similarity.
	return shared <= 1 && prefix < 4 ? 0 : score;
}

/** Signature lines ranked by similarity to the wanted member names (stable: ties keep declaration
 *  order), then the rest in declaration order, capped. Measured qwen 2m-r5 T49: for a failing
 *  `getPartsByPath`, declaration order emitted open/create/flush/close/revert and cut before getPart*. */
export function rankSignatures(lines: readonly string[], focus: readonly string[], cap: number): string[] {
	if (!focus.length) return lines.slice(0, cap);
	const scored = lines.map((line, i) => ({ line, i, score: Math.max(0, ...focus.map((f) => memberSimilarity(memberName(line), f))) }));
	const hits = scored.filter((x) => x.score > 0).sort((x, y) => y.score - x.score || x.i - y.i);
	const rest = scored.filter((x) => x.score === 0);
	return [...hits, ...rest].slice(0, cap).map((x) => x.line);
}

/** Display form of a javap line: java.lang qualifiers dropped (String, Object), nothing else changed. */
export const displaySignature = (line: string): string => line.replace(/\bjava\.lang\.(?=[A-Z])/g, "");

/** javap -public signatures for one class (method/constructor/field lines only), ranked toward the
 *  focus member names when given. */
export async function publicSignatures(classpath: string, fqcn: string, opts: { focus?: readonly string[]; limit?: number } = {}): Promise<string[]> {
	try {
		const out = await exec("javap", ["-cp", classpath, "-public", fqcn], { timeout: JAVAP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
		const lines = out
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.endsWith(";") && !l.startsWith("Compiled from") && !l.startsWith("package "));
		return rankSignatures(lines, opts.focus ?? [], opts.limit ?? SIG_LINES_PER_CLASS);
	} catch {
		return [];
	}
}

/** Member names a compiler error says do not exist or do not apply — what the model guessed wrong. */
export function failingMembers(output: string): string[] {
	const out = new Set<string>();
	for (const m of output.matchAll(/symbol:\s+(?:method|variable)\s+(\w+)/g)) out.add(m[1]!);
	for (const m of output.matchAll(/\b(?:method|constructor)\s+(\w+)\s+in\s+(?:class|interface|enum)\b/g)) out.add(m[1]!);
	return [...out];
}

/** Classes named in compiler error lines: fully-qualified names anywhere in an error, plus the simple
 *  names javac prints after `symbol: class`, `location: class`, `of type`. These are exactly the
 *  APIs the model guessed wrong — the facts worth injecting after a failed build. */
export function classesInCompileErrors(output: string): { fqcns: string[]; simple: string[] } {
	const errorLines = output.split("\n").filter((l) => /\b(ERROR|error:)|symbol:|location:|incompatible types|cannot be converted|unreported exception|cannot find symbol|cannot be applied/.test(l));
	const fqcns = new Set<string>();
	const simple = new Set<string>();
	for (const l of errorLines) {
		for (const m of l.matchAll(/\b((?:[a-z][\w]*\.)+[A-Z][\w]*(?:[.$][A-Z][\w]*)*)/g)) {
			const fq = m[1]!.replace(/\$/g, ".");
			if (/\.java$/.test(fq) || fq.startsWith("java.lang.") || /^(src|main|test)\./.test(fq)) continue;
			fqcns.add(fq);
			// A nested class's outer class carries the constructors the nested one is used with.
			const outer = /^((?:[a-z][\w]*\.)+[A-Z][\w]*)\./.exec(fq)?.[1];
			if (outer) fqcns.add(outer);
		}
		for (const m of l.matchAll(/(?:symbol:\s+class|location:\s+(?:class|interface)|of type)\s+([A-Z][\w]*)/g)) simple.add(m[1]!);
	}
	return { fqcns: [...fqcns], simple: [...simple] };
}
