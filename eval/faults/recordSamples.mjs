/**
 * Runs the samples of eval/faults/samples/*.json with the real tools and stores what they print, for the rules' tests.
 * node eval/faults/recordSamples.mjs [names…] — PYTEST, JS (a node_modules/.bin folder) and JDK say where those tools
 * are; a sample whose tool is not there keeps its last output.
 */
import "../../scripts/workspace.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = path.join(import.meta.dirname, "samples");
const only = process.argv.slice(2);
const write = (root, files, encoding) => Object.entries(files ?? {}).forEach(([f, t]) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t, encoding); });
const run = (command, cwd) => new Promise((done) => {
	const child = spawn("/bin/bash", ["-c", command], { cwd, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: undefined, CI: "1", COLUMNS: "120", NODE_TEST_CONTEXT: undefined, npm_config_update_notifier: "false" }, timeout: 180_000 });
	let out = "";
	child.stdout.on("data", (d) => { out += d; });
	child.stderr.on("data", (d) => { out += d; });
	child.on("close", (code) => done({ code, out }));
});
/** A Java build's output without what is long and never read: the parts of traces inside libraries, the start-up lines. */
const steady = (t) => t.replace(/(?:^[ \t]+at (?!com\.(?:example|other)\.)[^\n]*\n){4,}/gm, (all) => `${all.split("\n").slice(0, 3).join("\n")}\n`).replace(/^(?:\S+ +(?:INFO|DEBUG) .*|[ .\\/|_'()=:,\w-]*(?:__|\\{2}|=====).*)\n/gm, "").replace(/\d{4}-\d\d-\d\dT[\d:.+Z-]+/g, "2026-01-01T00:00:00.000Z").replace(/ (\d+) ---/g, " 1 ---").replace(/in \d+m?s\b/g, "in 1s");
const jobs = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith(".json") && (!only.length || only.includes(x.slice(0, -5))))) {
	const file = path.join(DIR, f);
	const set = JSON.parse(fs.readFileSync(file, "utf8"));
	for (const [name, s] of Object.entries(set.samples)) {
		jobs.push(async () => {
			const command = s.run ?? set.setup.run;
			const needs = /\$([A-Z]+)\b/.exec(command)?.[1];
			if (needs && !process.env[needs]) return;
			const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kx-sample-")));
			// A project to begin from, for what text cannot hold (Gradle's wrapper).
			if (set.setup.copy) fs.cpSync(path.join(import.meta.dirname, "../..", set.setup.copy), root, { recursive: true });
			for (const w of set.setup.without ?? []) fs.rmSync(path.join(root, w), { recursive: true });
			write(root, set.setup.files);
			write(root, set.setup.latin1, "latin1");
			write(root, s.files);
			for (const w of s.without ?? []) fs.rmSync(path.join(root, w));
			if (needs === "JS") fs.symlinkSync(path.dirname(process.env.JS), path.join(root, "node_modules"));
			const { code, out } = await run(command, root);
			// The folder of this run, and what differs from one run to the next.
			s.output = out.split(root).join("/work").replace(/\r/g, "").replaceAll(os.homedir(), "~").trimEnd();
			if (set.setup.copy) s.output = steady(s.output);
			if (code === 0) console.log(`${f}: ${name} did not fail`);
			fs.rmSync(root, { recursive: true, force: true });
		});
	}
	process.on("exit", () => fs.writeFileSync(file, `${JSON.stringify(set, null, "\t")}\n`));
}
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => { while (next < jobs.length) await jobs[next++](); }));
console.log(`${jobs.length} samples run`);
