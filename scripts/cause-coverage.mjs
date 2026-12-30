#!/usr/bin/env node
/** Bundles eval/causeCoverage.ts with esbuild and runs it — no extra runtime deps. */
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";

mkdirSync("eval/.build", { recursive: true });
const out = path.join("eval/.build", "causeCoverage.mjs");
buildSync({
	entryPoints: ["eval/causeCoverage.ts"],
	outfile: out,
	bundle: true,
	platform: "node",
	format: "esm",
	external: ["better-sqlite3"],
	target: "node20",
	banner: { js: 'import{createRequire}from"module";const require=createRequire(import.meta.url);' },
	logLevel: "silent",
});
const r = spawnSync(process.execPath, [out, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 2);
