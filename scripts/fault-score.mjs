#!/usr/bin/env node
/** Bundles eval/faultScore.ts (or the file --entry= names in eval/) with esbuild and runs it — no extra runtime deps. */
import "./workspace.mjs";
import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const entry = args.find((a) => a.startsWith("--entry="))?.slice(8) ?? "faultScore";
mkdirSync("eval/.build", { recursive: true });
const out = path.join("eval/.build", `${entry}.mjs`);
buildSync({
	entryPoints: [`eval/${entry}.ts`],
	outfile: out,
	bundle: true,
	platform: "node",
	format: "esm",
	external: ["better-sqlite3"],
	target: "node20",
	banner: { js: 'import{createRequire}from"module";const require=createRequire(import.meta.url);' },
	logLevel: "silent",
});
const r = spawnSync(process.execPath, [out, ...args.filter((a) => !a.startsWith("--entry="))], { stdio: "inherit" });
process.exit(r.status ?? 2);
