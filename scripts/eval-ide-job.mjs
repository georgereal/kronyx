#!/usr/bin/env node
/** Bundles eval/ideJob.ts with esbuild and runs it — no checked-in shadow build. */
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { preflight } from "./evalPreflight.mjs";

// Web app and backend must answer before any IDE run starts (see evalPreflight.mjs).
if (!(await preflight())) process.exit(3);

mkdirSync("eval/.build", { recursive: true });
const out = path.join("eval/.build", "ideJob.mjs");
buildSync({
	entryPoints: ["eval/ideJob.ts"],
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
