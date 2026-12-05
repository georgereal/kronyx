/**
 * In-place evaluation of a real project: the model works in the user's own
 * working tree, and the tree is restored from a verified backup after each model.
 * Nothing is restored unless it has been checked against the manifest first, and
 * the manifest is the only definition of "pristine".
 */

import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, existsSync } from "node:fs";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

/** repo-relative path -> sha256 of its content */
export type Manifest = Map<string, string>;

/**
 * Paths the IDE and the build write on their own: the live session log (.kronyx), build
 * output (target), and version-control data (.git). They are not part of the project's
 * source, so they are neither checked for pristineness nor restored from the backup —
 * restoring them would overwrite the user's live session log with an old copy.
 */
const OUTSIDE_SCOPE = /^(\.kronyx|target|\.git)(\/|$)/;

const sha256 = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Every regular file under root, repo-relative, sorted. Symlinks are not followed; out-of-scope paths are skipped. */
export function listFiles(root: string): string[] {
	const out: string[] = [];
	const visit = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const abs = path.join(dir, name);
			const rel = path.relative(root, abs);
			if (OUTSIDE_SCOPE.test(rel)) continue;
			const st = lstatSync(abs);
			if (st.isDirectory()) visit(abs);
			else if (st.isFile()) out.push(rel);
		}
	};
	visit(root);
	return out.sort();
}

/** Parses a `shasum -a 256` manifest ("<hash>  ./<path>" per line). */
export function readManifest(file: string): Manifest {
	const out: Manifest = new Map();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
		if (m) out.set(m[2]!.replace(/^\.\//, ""), m[1]!);
	}
	return out;
}

/** Everything that differs from the manifest: missing, changed, or extra files. */
export function diffTree(root: string, manifest: Manifest): { missing: string[]; changed: string[]; extra: string[] } {
	const scoped = new Map([...manifest].filter(([rel]) => !OUTSIDE_SCOPE.test(rel)));
	const present = new Set(listFiles(root));
	const missing: string[] = [];
	const changed: string[] = [];
	for (const [rel, hash] of scoped) {
		if (!present.has(rel)) missing.push(rel);
		else if (sha256(path.join(root, rel)) !== hash) changed.push(rel);
	}
	const extra = [...present].filter((rel) => !scoped.has(rel));
	return { missing, changed, extra };
}

/** Throws unless the tree matches the manifest exactly. */
export function assertPristine(root: string, manifest: Manifest): void {
	const d = diffTree(root, manifest);
	const total = d.missing.length + d.changed.length + d.extra.length;
	if (total > 0) {
		throw new Error(`working tree does not match its backup (${d.missing.length} missing, ${d.changed.length} changed, ${d.extra.length} extra) — refusing to run in place. First: ${[...d.changed, ...d.missing, ...d.extra].slice(0, 3).join(", ")}`);
	}
}

/**
 * Restores the tree from the backup tar: deletes every file the backup does not
 * have, re-extracts the backup, then verifies the result against the manifest.
 */
export function restoreTree(root: string, backupTar: string, manifest: Manifest): void {
	for (const rel of diffTree(root, manifest).extra) unlinkSync(path.join(root, rel));
	// Extract only the in-scope members: the archive also holds the IDE's live log and build output.
	const members = [...manifest.keys()].filter((rel) => !OUTSIDE_SCOPE.test(rel)).map((rel) => `./${rel}`);
	const untar = spawnSync("tar", ["-xf", backupTar, "-C", root, ...members], { encoding: "utf8" });
	if (untar.status !== 0) throw new Error(`restore failed: ${untar.stderr}`);
	const after = diffTree(root, manifest);
	const left = after.missing.length + after.changed.length + after.extra.length;
	if (left > 0) throw new Error(`restore left ${left} difference(s) — the workspace needs manual attention. First: ${[...after.changed, ...after.missing, ...after.extra].slice(0, 3).join(", ")}`);
}

/** Backup location from the gitignored .env.eval: a directory holding tree.tar and manifest.sha256. */
export function backupLocation(envValue: string | undefined): { tar: string; manifest: Manifest } {
	if (!envValue) throw new Error("KRONYX_EVAL_PROJECT_BACKUP is not set in .env.eval");
	const tar = path.join(envValue, "tree.tar");
	const manifestFile = path.join(envValue, "manifest.sha256");
	if (!existsSync(tar) || !existsSync(manifestFile)) throw new Error(`backup incomplete at ${envValue}`);
	return { tar, manifest: readManifest(manifestFile) };
}

/**
 * Refuses to start a run from a baseline that does not build. The baseline is the state every
 * model starts from, so a broken baseline makes every run measure the same leftover failure.
 * Compiles a fresh extraction of the backup, so the user's working tree is never built or written.
 */
export function assertBackupBuilds(backupTar: string): void {
	const dir = mkdtempSync(path.join(os.tmpdir(), "kronyx-baseline-"));
	const untar = spawnSync("tar", ["-xf", backupTar, "-C", dir], { encoding: "utf8" });
	if (untar.status !== 0) throw new Error(`baseline extraction failed: ${untar.stderr}`);
	const build = spawnSync("mvn", ["-q", "-B", "-DskipTests", "compile"], { cwd: dir, encoding: "utf8", timeout: 240000 });
	rmSync(dir, { recursive: true, force: true });
	if (build.status !== 0) {
		const err = (build.stdout + build.stderr).split("\n").find((l) => /ERROR.*\.java/.test(l)) ?? "maven failed";
		throw new Error(`baseline does not compile — refusing to run: ${err.slice(0, 200)}`);
	}
}
