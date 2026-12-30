#!/usr/bin/env node
/** Bundles eval/cli.ts with esbuild and runs it — no extra runtime deps. */
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";

// Built inside the repo so externalized deps (better-sqlite3) resolve
// against the project's node_modules.
mkdirSync("eval/.build", { recursive: true });
const out = path.join("eval/.build", "cli.mjs");
buildSync({
	entryPoints: ["eval/cli.ts"],
	outfile: out,
	bundle: true,
	platform: "node",
	format: "esm",
	// better-sqlite3 is a native module — bundled inline its binding loader
	// loses __dirname. Left external, node resolves it from node_modules.
	external: ["better-sqlite3"],
	target: "node20",
	banner: { js: 'import{createRequire}from"module";const require=createRequire(import.meta.url);' },
	logLevel: "silent",
});
const r = spawnSync(process.execPath, [out, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 2);
