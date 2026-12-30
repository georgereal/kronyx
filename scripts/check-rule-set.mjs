#!/usr/bin/env node
/** Bundles eval/ruleSetCheckCli.ts with esbuild and runs it: compares rules/default.json with the published set. */
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";

mkdirSync("eval/.build", { recursive: true });
const out = path.join("eval/.build", "ruleSetCheck.mjs");
buildSync({
	entryPoints: ["eval/ruleSetCheckCli.ts"],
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
