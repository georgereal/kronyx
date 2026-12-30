/**
 * Which folders a walk through a project leaves out (vscode-free, pure). `build`, `out` and `target` hold what a build wrote,
 * except inside a source folder, where they are packages: `src/main/java/build/Depends.java` was invisible to eleven walks, so
 * the harness neither traced that program nor found its files.
 */
const OUTPUT = new Set(["target", "build", "dist", "out", "bin", "obj", "vendor", "coverage"]);

/** Whether a folder is left out: `skip` holds the names a walk leaves out, `dir` is the folder's parent (absolute or relative to `root`). */
export function skipsDir(skip: ReadonlySet<string>, name: string, dir: string, root = ""): boolean {
	if (!skip.has(name)) return false;
	const inside = root && dir.startsWith(root) ? dir.slice(root.length) : dir;
	return !OUTPUT.has(name) || !/(?:^|[\\/])src(?:[\\/]|$)/.test(inside);
}

/** The same for one of a path's folders. */
export const inSkippedDir = (skip: ReadonlySet<string>, rel: string): boolean => {
	const parts = rel.split("/");
	return parts.slice(0, -1).some((name, i) => skipsDir(skip, name, parts.slice(0, i).join("/")));
};
