#!/usr/bin/env node
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
mkdirSync("eval/.build", { recursive: true });
buildSync({
	entryPoints: ["eval/reGates.ts"],
	outfile: "eval/.build/reGates.mjs",
	bundle: true,
	platform: "node",
	format: "esm",
	external: ["better-sqlite3"],
	target: "node20",
	banner: { js: 'import{createRequire}from"module";const require=createRequire(import.meta.url);' },
	logLevel: "silent",
});
const r = spawnSync(process.execPath, ["eval/.build/reGates.mjs", ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 2);
