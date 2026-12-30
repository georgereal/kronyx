/** The Java language server keeps an index of about 80 MB for every folder an eval opens, and each run opens a new one:
 *  290 of them filled 25 GB. It is worth nothing once the run is over, so the driver deletes it. */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";

/** Folders the evals make, and nobody else (`fixtureWorkspace`). */
const EVAL_WORKSPACE = /^kronyx-eval-ws-\w+$/;
const CACHE = "redhat.java";

/** The language server is started with its index folder on its command line. */
const inUse = (dir: string): boolean => spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).status === 0;

/** Deletes the language server's index for eval workspaces under an editor profile: `only` that workspace, or every one.
 *  A folder that is not an eval workspace, or whose index is still in use after `waitMs`, is left alone. Never throws:
 *  a run's result does not depend on it. Returns how many were deleted. */
export async function dropEditorCaches(userDataDir: string, o: { only?: string; waitMs?: number; busy?: (dir: string) => boolean } = {}): Promise<number> {
	const store = path.join(userDataDir, "User", "workspaceStorage");
	const busy = o.busy ?? inUse;
	let dropped = 0;
	try {
		if (!existsSync(store)) return 0;
		for (const id of readdirSync(store)) {
			const cache = path.join(store, id, CACHE);
			try {
				if (!existsSync(cache)) continue;
				const { folder } = JSON.parse(readFileSync(path.join(store, id, "workspace.json"), "utf8")) as { folder?: string };
				const name = path.basename(decodeURIComponent(folder ?? ""));
				if (!EVAL_WORKSPACE.test(name) || (o.only && path.basename(o.only) !== name)) continue;
				const until = Date.now() + (o.waitMs ?? 0);
				while (busy(cache) && Date.now() < until) await new Promise((r) => setTimeout(r, 2000));
				if (busy(cache)) {
					console.log(`[eval-job] editor cache of ${name} is still in use; the next run deletes it`);
					continue;
				}
				rmSync(cache, { recursive: true, force: true });
				dropped++;
			} catch {
				/* no or unreadable workspace.json, or a file still being written: the next run tries again */
			}
		}
	} catch {
		/* no such profile */
	}
	if (dropped) console.log(`[eval-job] deleted the editor's Java cache of ${dropped} finished eval workspace${dropped === 1 ? "" : "s"}`);
	return dropped;
}
