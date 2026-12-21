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
