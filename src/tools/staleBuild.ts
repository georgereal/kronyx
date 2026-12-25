/**
 * Stale IDE-compiled class sweep (vscode-free). The Java language server
 * (Eclipse compiler) writes class files into target/ or build/ while the user —
 * or the agent — is mid-edit; where the source had errors, ECJ emits a stub that
 * throws `java.lang.Error: Unresolved compilation problem(s)`. Maven/Gradle's
 * incremental check then says "Nothing to compile" and runs the stub (measured
 * 2026-12-16: tests "failed" from a stale test class the model never touched,
 * and the model blamed its own write). A class carrying that marker is never a
 * valid artifact, so deleting exactly those files before a verification run is
 * safe and makes the build tool rebuild them. Nothing else is touched.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const MARKER = Buffer.from("Unresolved compilation problem");
const OUTPUT_DIRS = ["target/classes", "target/test-classes", "build/classes", "build/test-classes"];
const MAX_FILES = 20_000;
const MAX_CLASS_BYTES = 2_000_000;

export function purgeIdeStubClasses(root: string): string[] {
	const removed: string[] = [];
	let seen = 0;
	const walk = (dir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (seen >= MAX_FILES) return;
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile() && e.name.endsWith(".class")) {
				seen++;
				try {
					if (fs.statSync(p).size > MAX_CLASS_BYTES) continue;
					if (fs.readFileSync(p).includes(MARKER)) {
						fs.unlinkSync(p);
						removed.push(path.relative(root, p));
					}
				} catch {
					/* unreadable or already gone — leave it */
				}
			}
		}
	};
	for (const d of OUTPUT_DIRS) walk(path.join(root, d));
	return removed;
}

// target/maven-status is the compiler plugin's incremental state: with it, a class newer than its source is taken as
// up to date (nemotron adv-v10-plan-r8: a language-server stub written after the clear made a broken file pass). Without
// it the plugin recompiles every source — measured: the same stub no longer hides the error.
const CLASS_OUTPUT_DIRS = ["target/classes", "target/test-classes", "target/maven-status", "build/classes", "build/test-classes"];

/**
 * Removes the JVM class output directories so the next compile rebuilds every class from source. Maven and
 * Gradle judge "up to date" from class-file timestamps, and the IDE language server writes stub classes after
 * a save, which can land after a stub purge and make an incremental compile report success on sources that do
 * not compile (adv-nemotron-v4: 14 of 15 model compiles had to purge a stub and then failed, while the
 * post-edit check passed without one). Only generated output is removed; sources are never touched.
 */
export function clearJvmClassOutputs(root: string): string[] {
	const removed: string[] = [];
	for (const rel of CLASS_OUTPUT_DIRS) {
		const abs = path.join(root, rel);
		if (!fs.existsSync(abs)) continue;
		fs.rmSync(abs, { recursive: true, force: true });
		removed.push(rel);
	}
	return removed;
}

/** The compile errors an IDE stub class carries, read from its constant pool: ECJ writes the problem text into the
 *  stub's `Unresolved compilation problem…` message. */
function stubMessage(buf: Buffer): string | undefined {
	const at = buf.indexOf(MARKER);
	if (at < 0) return undefined;
	let end = at;
	while (end < buf.length && end - at < 600) {
		const b = buf[end]!;
		if (b < 0x09 || (b > 0x0a && b < 0x20)) break;
		end++;
	}
	return buf.subarray(at, end).toString("utf8").replace(/\s+/g, " ").trim();
}

/** IDE stub classes now in the output directories, with the errors each carries. Nothing is removed. */
export function ideStubClasses(root: string): Array<{ file: string; message?: string }> {
	const out: Array<{ file: string; message?: string }> = [];
	let seen = 0;
	const walk = (dir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (seen >= MAX_FILES) return;
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile() && e.name.endsWith(".class")) {
				seen++;
				try {
					if (fs.statSync(p).size > MAX_CLASS_BYTES) continue;
					const buf = fs.readFileSync(p);
					if (buf.includes(MARKER)) out.push({ file: path.relative(root, p), message: stubMessage(buf) });
				} catch {
					/* unreadable or already gone */
				}
			}
		}
	};
	for (const d of OUTPUT_DIRS) walk(path.join(root, d));
	return out;
}

/**
 * A passing JVM build is checked for IDE stubs written while it ran. The Java language server compiles into the same
 * target/classes (m2e) and writes a stub for a source with errors; when that stub lands after the pre-build purge and
 * before Maven's staleness check, Maven skips the source and the build "passes" (nemotron adv-v10-plan-r8 T3:
 * `String /*humanSize*\/ = matcher.group(3);` passed `mvn -q test-compile` in 1.8s). A stub after a pass means the
 * pass did not compile that source: the stubs are removed and the build runs once more. If stubs appear again, the
 * build is reported failed with the errors the stubs carry — the language server's compiler found them.
 */
export async function confirmJvmPass<T extends { ok: boolean; output: string }>(root: string, rerun: () => Promise<T>): Promise<{ result?: T; note?: string; stubErrors?: string }> {
	const first = ideStubClasses(root);
	if (!first.length) return {};
	purgeIdeStubClasses(root);
	clearJvmClassOutputs(root);
	const result = await rerun();
	const again = ideStubClasses(root);
	const names = first.map((s) => s.file).slice(0, 3).join(", ");
	const note = `[harness: the build passed while ${first.length} IDE-compiled class file(s) with compile errors sat in the output (${names}); they were removed and the build ran again]`;
	if (!result.ok || !again.length) return { result, note };
	purgeIdeStubClasses(root);
	const errors = again.map((s) => `${s.file}: ${s.message ?? "Unresolved compilation problem"}`).join("\n");
	return { result: { ...result, ok: false }, note, stubErrors: errors };
}
