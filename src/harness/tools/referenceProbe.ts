/**
 * Filesystem reference probe (vscode-free): the production implementation of
 * the ReferenceProbe port. Walks the workspace once per query, restricted to
 * the requested extension family, and returns the files containing the symbol
 * as a whole word. Bounded (skipped dirs, file-size and file-count caps) so a
 * finish-time gate never turns into a workspace-wide scan of vendored code.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import type { ReferenceProbe } from "../core/policies/references";
import { skipsDir } from "../../tools/buildDirs";

const SKIP_DIRS = new Set(["node_modules", ".git", "target", "build", "dist", "out", ".kronyx", ".gradle", ".idea", ".venv", "__pycache__"]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function createFsReferenceProbe(root: string): ReferenceProbe {
	return {
		async referencedBy(symbol, opts) {
			if (!symbol) return [];
			const exclude = new Set(opts.exclude.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")));
			const extensions = new Set(opts.extensions.map((e) => e.toLowerCase().replace(/^\./, "")));
			const needle = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
			const hits: string[] = [];
			let scanned = 0;
			const walk = async (dir: string): Promise<void> => {
				let entries;
				try {
					entries = await readdir(dir, { withFileTypes: true });
				} catch {
					return;
				}
				for (const entry of entries) {
					if (scanned >= MAX_FILES) return;
					const abs = path.join(dir, entry.name);
					if (entry.isDirectory()) {
						if (!skipsDir(SKIP_DIRS, entry.name, dir, root)) await walk(abs);
						continue;
					}
					if (!entry.isFile()) continue;
					const ext = path.extname(entry.name).slice(1).toLowerCase();
					if (!extensions.has(ext)) continue;
					const rel = path.relative(root, abs).split(path.sep).join("/");
					if (exclude.has(rel)) continue;
					try {
						const info = await stat(abs);
						if (info.size > MAX_FILE_BYTES) continue;
						scanned++;
						if (needle.test(await readFile(abs, "utf8"))) hits.push(rel);
					} catch {
						/* unreadable files can't hold a reference */
					}
				}
			};
			await walk(root);
			return hits;
		},
	};
}
