/**
 * The harness's own small Java programs (vscode-free), compiled once per version of their source and kept in the temp folder.
 * Each is compiled beside its place and moved there whole, so another run never finds half of it. A failed try is made again the
 * next time: a busy machine must not cost a run its help for good. Without a JDK it gives up after three.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const TRIES = 3;

/** `files`: name → text. `needs`: what is there once it is built. `more`: a shell command after the compiler. */
export function helperClasses(name: string, files: Record<string, string>, needs: readonly string[], more?: { args?: readonly string[]; then?: string }): () => Promise<string | undefined> {
	let built: Promise<string | undefined> | undefined;
	let left = TRIES;
	const make = async (): Promise<string | undefined> => {
		const home = path.join(tmpdir(), `kronyx-java-${name}-${createHash("sha256").update(JSON.stringify([files, more ?? 0])).digest("hex").slice(0, 12)}`);
		const whole = () => needs.every((f) => existsSync(path.join(home, f)));
		if (whole()) return home;
		let dir: string | undefined;
		try {
			dir = mkdtempSync(`${home}-`);
			for (const [f, text] of Object.entries(files)) writeFileSync(path.join(dir, f), text);
			await promisify(execFile)("javac", ["-nowarn", ...(more?.args ?? []), "-d", ".", ...Object.keys(files).filter((f) => f.endsWith(".java"))], { cwd: dir, timeout: 60_000 });
			if (more?.then) await promisify(execFile)("bash", ["-c", more.then], { cwd: dir, timeout: 60_000 });
			// One left without its classes, by a cleaned temp folder say, is in the way.
			if (existsSync(home) && !whole()) rmSync(home, { recursive: true, force: true });
			try { renameSync(dir, home); } catch { /* another run was first */ }
			return whole() ? home : undefined;
		} catch {
			return undefined;
		} finally {
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	};
	return () => (built ??= make().then((dir) => { if (!dir && --left > 0) built = undefined; return dir; }));
}
