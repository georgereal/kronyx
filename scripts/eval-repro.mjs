#!/usr/bin/env node
/** Interactive real-workspace eval reproduction. Prompts for the task,
 *  workspace and mode, then delegates to the eval runner. Models come from
 *  .env.eval as usual (override with KRONYX_EVAL_MODEL or --model after `--`). */
import { spawnSync } from "node:child_process";
import * as readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((r) => rl.question(q, (a) => r(a.trim())));

const task = await ask("Task prompt: ");
if (!task) { console.error("no task — aborting"); process.exit(2); }
const root = await ask("Workspace path: ");
if (!root) { console.error("no workspace — aborting"); process.exit(2); }
const mode = (await ask("Mode [plan/code] (plan): ")) || "plan";
rl.close();

const extra = process.argv.slice(2); // e.g. --model=… passthrough
const r = spawnSync(process.execPath, ["scripts/eval-live.mjs", `--task=${task}`, `--root=${root}`, `--mode=${mode}`, ...extra], { stdio: "inherit" });
process.exit(r.status ?? 2);
