/**
 * Where evals and tests put their working folders. KRONYX_EVAL_WORKSPACE (environment or .env.eval) names a folder, on another
 * drive for example; without it they stay in the system's temp folder. On macOS the folder may hold `kronyx.sparsebundle`,
 * a disk image that is mounted when needed: an exFAT drive takes 256 KB for the smallest file and gets a `._X.java` beside
 * `X.java`, which Maven compiles. docs/command.md says how to make one.
 * Importing this file is enough: it sets TMPDIR, and everything started afterwards inherits it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

const IMAGE = "kronyx.sparsebundle";

function setting() {
	if (process.env.KRONYX_EVAL_WORKSPACE !== undefined) return process.env.KRONYX_EVAL_WORKSPACE;
	try { return /^\s*KRONYX_EVAL_WORKSPACE\s*=\s*(.*?)\s*$/m.exec(readFileSync(".env.eval", "utf8"))?.[1]?.replace(/^(["'])(.*)\1$/, "$2"); } catch { return undefined; }
}

/** The image's mount point, mounting it when it is not. */
function mounted(image) {
	const run = spawnSync("hdiutil", ["attach", "-nobrowse", "-owners", "on", image], { encoding: "utf8" });
	const at = /\t(\/Volumes\/[^\n]+)$/m.exec(run.stdout ?? "")?.[1]?.trim();
	if (!at) throw new Error(`${image} cannot be mounted: ${(run.stderr ?? "").trim()}`);
	return at;
}

const folder = setting();
if (folder) {
	// Never the local disk instead: it was asked to stay free.
	if (!existsSync(folder)) throw new Error(`KRONYX_EVAL_WORKSPACE is ${folder}, which is not there. Connect the drive, or set KRONYX_EVAL_WORKSPACE= (empty) to work in the system's temp folder.`);
	const image = path.join(folder, IMAGE);
	const tmp = path.join(process.platform === "darwin" && existsSync(image) ? mounted(image) : folder, "tmp");
	mkdirSync(tmp, { recursive: true });
	process.env.TMPDIR = tmp;
	// The scripts and workers started from here need not look again.
	process.env.KRONYX_EVAL_WORKSPACE = "";
}
