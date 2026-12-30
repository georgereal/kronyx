#!/usr/bin/env node
/** Bundles eval/ingestSession.ts with esbuild and runs it (same bundling as eval-live.mjs). */
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";

mkdirSync("eval/.build", { recursive: true });
const out = path.join("eval/.build", "ingestSession.mjs");
buildSync({
	entryPoints: ["eval/ingestSession.ts"],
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
