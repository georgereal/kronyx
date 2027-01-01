/** Follows one failing test of Node's own runner through the project's code (vscode-free). A module loaded before the test
 *  file starts a worker, which debugs the main thread through Node's inspector: it stops at every line of the project's
 *  code the test reaches, writes down the variables and lets it go on. */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { cutAt, renderFollowed, type FollowedCall } from "../engine/follow";
import { readText } from "../engine/read";
import type { FollowPlan } from "../types";
import { builtFile, sourceLine, testAt, testCalled, testNames } from "./project";

const TRACE = String.raw`const { Worker, isMainThread, workerData } = require("node:worker_threads");
const path = require("node:path");
if (isMainThread) {
	const cfg = JSON.parse(process.env.KRONYX_FOLLOW || "null");
	const file = process.argv[1] ? path.resolve(process.argv[1]) : "";
	const real = (f) => { try { return require("node:fs").realpathSync(f); } catch { return f; } };
	if (cfg && file && (cfg.vitest ? /[\\/]vitest[\\/]dist[\\/]workers[\\/]forks/.test(file) : real(file) === cfg.file)) {
		const { inspect } = require("node:util");
		const cut = (t) => (t.length <= 110 ? t : t.slice(0, 100) + "…");
		// A page's elements, React's and their events hold half the program: they are named by what they are.
		const page = (v) => { if (!v || typeof v !== "object") return; if (typeof v.nodeType === "number") return v.outerHTML ? cut(v.outerHTML) : "<" + v.nodeName + ">"; if (v.$$typeof && "props" in v) return "<" + (typeof v.type === "string" ? v.type : (v.type && (v.type.displayName || v.type.name)) || "…") + " …/>"; if (v.nativeEvent || (typeof v.type === "string" && v.target && v.target.nodeType)) return "<event " + v.type + " on " + cut((v.target && v.target.outerHTML) || "?") + ">"; };
		const show = (v) => { let t; try { t = page(v) || inspect(Array.isArray(v) && v.some(page) ? v.slice(0, 6).map((x) => page(x) || x) : Array.isArray(v) && "index" in v && "input" in v ? [...v] : v, { depth: 3, breakLength: Infinity, compact: true, maxArrayLength: 12, maxStringLength: 110 }); } catch { t = "<" + typeof v + ">"; } t = t.replace(/,? \[Symbol\((?:trigger_)?async_id_symbol\)\]: \d+/g, ""); return t.length <= 140 ? t : t.slice(0, 95) + " … " + t.slice(-40); };
		Object.defineProperty(globalThis, "__kronyxShow", { enumerable: false, value: { one: show, all: (o) => { const r = {}; for (const k of Object.keys(o)) { try { if (typeof o[k] === "function" && /^bound dispatch(?:SetState|Reducer\w*)$/.test(o[k].name)) continue; r[k] = show(o[k]); } catch { } } return r; } } });
		const flag = new Int32Array(new SharedArrayBuffer(4));
		new Worker(__filename, { workerData: { kronyx: cfg, flag }, execArgv: [], env: {} }).unref();
		const end = Date.now() + 4000;
		// Not Atomics.wait: the inspector reaches a thread that runs, not one that waits.
		while (Atomics.load(flag, 0) === 0 && Date.now() < end);
	}
} else if (workerData && workerData.kronyx && !globalThis.__kronyxOnce) {
	globalThis.__kronyxOnce = true;
	const { Session } = require("node:inspector");
	const { fileURLToPath } = require("node:url");
	const fs = require("node:fs");
	const { kronyx: cfg, flag } = workerData;
	const s = new Session();
	s.connectToMainThread();
	// A worker with nothing to wait for ends.
	setInterval(() => undefined, 1000);
	// Whatever goes wrong here, the test run goes on: without a debugger the main thread is free.
	const leave = () => { try { s.disconnect(); } catch { } };
	// Out of time, what is recorded so far is not the whole.
	const late = () => { try { fs.writeFileSync(cfg.out + ".late", ""); } catch { } leave(); };
	setTimeout(late, 15000 * cfg.room);
	const post = (m, p) => new Promise((ok) => s.post(m, p, (e, r) => ok(e ? undefined : r)));
	// Vitest runs what its compiler made of a file, with the way back to the file's own lines beside it.
	const maps = new Map();
	const B = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	const decode = (url) => {
		const m = /^data:application\/json[^,]*;base64,(.*)$/.exec(url || "");
		if (!m) return undefined;
		let at = 0;
		return JSON.parse(Buffer.from(m[1], "base64").toString("utf8")).mappings.split(";").map((l) => {
			let col = 0;
			const out = [];
			for (const seg of l.split(",")) {
				if (!seg) continue;
				const n = [];
				for (let i = 0, v = 0, sh = 0; i < seg.length; i++) { const d = B.indexOf(seg[i]); v += (d & 31) << sh; if (d & 32) sh += 5; else { n.push(v & 1 ? -(v >> 1) : v >> 1); v = 0; sh = 0; } }
				col += n[0];
				if (n.length > 1) { at += n[2]; out.push([col, at + 1]); }
			}
			return out;
		});
	};
	// The line of the file, from 1. Undefined: the compiler's own code.
	const own = (loc) => { const m = maps.get(loc.scriptId); if (!m) return loc.lineNumber + 1; const l = m[loc.lineNumber] || []; let r = l[0]; for (const x of l) if (x[0] <= (loc.columnNumber || 0)) r = x; return r && r[1]; };
	const scripts = new Map(), waiting = new Set(), calls = [], open = [];
	let stops = 0;
	const local = (url) => { try { return url.startsWith("file:") ? fileURLToPath(url) : url; } catch { return url; } };
	const marks = async (id) => {
		const r = await post("Debugger.getPossibleBreakpoints", { start: { scriptId: id, lineNumber: 0, columnNumber: 0 } });
		const lines = new Set();
		// What the compiler wrote around the file's code is no step of it.
		const made = maps.has(id) ? ((await post("Debugger.getScriptSource", { scriptId: id })) || { scriptSource: "" }).scriptSource.split("\n") : [];
		for (const l of (r && r.locations) || []) {
			if (/__vite_ssr_(?:exportName|import)__/.test(made[l.lineNumber] || "")) continue;
			if (l.type !== "return" && lines.has(l.lineNumber)) continue;
			if (l.type !== "return") lines.add(l.lineNumber);
			await post("Debugger.setBreakpoint", { location: { scriptId: id, lineNumber: l.lineNumber, columnNumber: l.columnNumber } });
		}
	};
	s.on("Debugger.scriptParsed", ({ params: p }) => {
		const file = local(p.url || "");
		scripts.set(p.scriptId, file);
		if (cfg.vitest && file.startsWith(cfg.root + path.sep)) try { const m = decode(p.sourceMapURL); if (m) maps.set(p.scriptId, m); } catch { }
		if (file.startsWith(cfg.root + path.sep) && file !== cfg.file && !file.includes("/node_modules/")) waiting.add(p.scriptId);
	});
	const testLine = (frames) => { for (const f of frames) if (scripts.get(f.location ? f.location.scriptId : f.scriptId) === cfg.file) { const n = own(f.location || f); if (n >= cfg.from && n <= cfg.to) return n; } };
	const fromTest = (p) => { let at = testLine(p.callFrames); for (let a = p.asyncStackTrace; at === undefined && a; a = a.parent) at = testLine(a.callFrames); return at; };
	const text = async (o) => {
		if (!o) return undefined;
		if (o.objectId === undefined) return o.type === "string" ? JSON.stringify(o.value).slice(0, 140) : o.unserializableValue || (o.type === "undefined" ? "undefined" : String(o.value));
		const r = await post("Runtime.callFunctionOn", { objectId: o.objectId, functionDeclaration: "function(){return globalThis.__kronyxShow.one(this)}", returnByValue: true });
		return r && r.result ? String(r.result.value) : o.description;
	};
	const variables = async (f) => {
		const out = {};
		// The function's own, not those of the functions it stands in.
		const last = f.scopeChain.findIndex((x) => x.type === "local");
		for (const sc of f.scopeChain.slice(0, last < 0 ? undefined : last + 1).reverse()) {
			if (!["local", "block", "catch"].includes(sc.type) || !sc.object.objectId) continue;
			const r = await post("Runtime.callFunctionOn", { objectId: sc.object.objectId, functionDeclaration: "function(){return globalThis.__kronyxShow.all(this)}", returnByValue: true });
			Object.assign(out, r && r.result && r.result.value);
		}
		if (f.this && f.this.type === "object" && f.this.objectId && !/^(?:global|Object|Module|TestContext)$/.test(f.this.className || "")) out.this = await text(f.this);
		return out;
	};
	// A variable not yet reached reads as undefined, like an argument that is: named only when nothing else was given.
	const given = (now) => { const all = Object.entries(now), set = all.filter(([, v]) => v !== "undefined"); return Object.fromEntries(set.length ? set : all.slice(0, 1)); };
	const stop = async (p) => {
		if (p.reason === "instrumentation") {
			const id = p.data && p.data.scriptId, file = scripts.get(id);
			if (waiting.delete(id)) await marks(id);
			// Inside the test a stop is needed only once: from there on its frame is on the stack.
			if (file === cfg.file) for (const [g, l] of (maps.get(id) || []).entries()) if (l.some((x) => x[1] === cfg.from)) { await post("Debugger.setBreakpoint", { location: { scriptId: id, lineNumber: g } }); break; }
			return;
		}
		for (const id of [...waiting]) { waiting.delete(id); await marks(id); }
		// React calls a component with nothing, to name it in its error: no step of the program.
		if (p.callFrames.some((x) => /^(?:describeNativeComponentFrame|DetermineComponentFrameRoot)$/.test(x.functionName))) return;
		const f = p.callFrames[0], file = scripts.get(f.location.scriptId) || "";
		if (!file.startsWith(cfg.root + path.sep) || file === cfg.file || file.includes("/node_modules/") || !f.functionLocation) return;
		const key = [f.functionLocation.scriptId, f.functionLocation.lineNumber, f.functionLocation.columnNumber].join(":");
		const depth = p.callFrames.length;
		let line = own(f.location);
		// A return of a page's elements stands in no line of its own: the call is over all the same.
		if (line === undefined && f.returnValue) line = open.findLast((c) => c.key === key && c.depth === depth)?.rec.steps.at(-1)?.line;
		if (line === undefined) return;
		let call = open.findLast((c) => c.key === key && c.depth === depth) || open.findLast((c) => c.key === key && c.waits);
		const thrown = p.reason === "exception" || p.reason === "promiseRejection";
		// One that threw is over once its function starts again.
		if (call && call.rec.steps.some((x) => x.threw) && !thrown && line === call.first && !f.returnValue) { open.splice(open.indexOf(call), 1); call = undefined; }
		const from = call ? call.rec.from : fromTest(p);
		if (from === undefined || ++stops > 700) return;
		const now = await variables(f);
		if (!call) {
			if (calls.length >= 200) return;
			call = { key, depth, first: line, was: now, rec: { path: path.relative(cfg.root, file), name: f.functionName, line: own(f.functionLocation) || line, from, args: given(now), steps: [] } };
			open.push(call);
			calls.push(call.rec);
		} else call.depth = depth;
		const changed = Object.fromEntries(Object.entries(now).filter(([k, v]) => call.was[k] !== v && !(call.was[k] === undefined && v === "undefined")));
		call.was = now;
		const steps = call.rec.steps;
		if (Object.keys(changed).length && steps.length) steps.at(-1).set = { ...steps.at(-1).set, ...changed };
		if (thrown) {
			if (!steps.length || steps.at(-1).line !== line) steps.push({ line });
			const d = p.data || {};
			steps.at(-1).threw = String(d.description || d.value || "").split("\n")[0].slice(0, 200);
			call.rec.threw = steps.at(-1).threw;
			// The ones that called it end with it, unless a line of theirs runs again.
			for (const g of p.callFrames.slice(1)) for (const c of open) if (g.functionLocation && c.key === [g.functionLocation.scriptId, g.functionLocation.lineNumber, g.functionLocation.columnNumber].join(":")) c.rec.threw = call.rec.threw;
		} else {
			// One of its callees threw, and it goes on: the line that called it is where that came up.
			if (call.rec.threw && steps.length && !steps.at(-1).threw) steps.at(-1).threw = call.rec.threw;
			delete call.rec.threw;
			if (f.returnValue) {
				if (!steps.length || (steps.at(-1).line !== line && !/^\s*[})]*;?\s*$/.test(source(file, line)))) steps.push({ line });
				call.rec.returned = await text(f.returnValue);
				open.splice(open.indexOf(call), 1);
			} else steps.push({ line });
		}
		// The rest of an async function goes on from another stack.
		call.waits = /^\s*(?:await|.*\bawait\b)/.test(source(file, line));
		fs.writeFileSync(cfg.out, JSON.stringify(calls));
	};
	const texts = new Map();
	const source = (file, line) => { if (!texts.has(file)) { try { texts.set(file, fs.readFileSync(file, "utf8").split("\n")); } catch { texts.set(file, []); } } return texts.get(file)[line - 1] || ""; };
	s.on("Debugger.paused", async ({ params }) => { const slow = setTimeout(late, 3000 * cfg.room); try { await stop(params); } catch { } finally { clearTimeout(slow); s.post("Debugger.resume"); if (stops > 700) s.post("Debugger.disable"); } });
	(async () => {
		await post("Runtime.enable");
		await post("Debugger.enable");
		await post("Debugger.setAsyncCallStackDepth", { maxDepth: 16 });
		await post("Debugger.setPauseOnExceptions", { state: "all" });
		if (cfg.vitest) { await post("Debugger.setInstrumentationBreakpoint", { instrumentation: "beforeScriptWithSourceMapExecution" }); Atomics.store(flag, 0, 1); return; }
		// The project's modules are read by the time the test file runs: their lines are marked there.
		const url = "^(?:file://)?" + cfg.file.split("/").map((x) => encodeURIComponent(x).replace(/[.*+?^$()|[\]\\{}]/g, "\\$&")).join("/") + "$";
		for (const lineNumber of new Set([0, cfg.from - 1])) await post("Debugger.setBreakpointByUrl", { urlRegex: url, lineNumber });
		Atomics.store(flag, 0, 1);
	})();
}
`;

const quoted = (t: string) => `'${t.replace(/'/g, "'\\''")}'`;

const DROPPED = /^(?:-t|--testNamePattern|--reporter|--outputFile|--coverage|--watch|-w|--pool|--fileParallelism|--no-file-parallelism|--run|--ui|--bail|--shard)(?:[.=]|$)/;
/** The options a Vitest command is started with (`--environment jsdom`, `--config x`), without those that choose the tests or the report. */
export function vitestOptions(command: string): string {
	const words = (/\bvitest\b([^|;&<>\n]*)/.exec(command)?.[1] ?? "").replace(/\s\d$/, "").match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
	const kept: string[] = [];
	let value = false, drop = false;
	for (const w of words) {
		if (w.startsWith("-")) {
			drop = DROPPED.test(w);
			value = !w.includes("=") && w !== "--";
			if (!drop && w !== "--") kept.push(w);
		} else {
			if (value && !drop && !/\.(?:test|spec)\./.test(w)) kept.push(w);
			value = false;
		}
	}
	return kept.length ? ` ${kept.join(" ")}` : "";
}

export async function followNode(root: string, command: string, test: { path: string; name?: string; line: number }, patient = false): Promise<FollowPlan | undefined> {
	// An error inside a library may be printed without a line of the test: its name is what there is then.
	const text = readText(root, test.path) ?? "", plain = (t: string) => t.replace(/\W+/g, "_");
	const called = testNames(text).filter((n) => plain(n) === plain(test.name ?? ""));
	const name = (called.length === 1 ? called[0] : undefined) ?? testAt(text, test.line)?.name;
	// The tests through Vitest: only this one, in a process of its own, where the debugger finds it.
	const script = /\b(?:npm|pnpm|yarn)\b/.test(command) ? /"test[\w:]*"\s*:\s*"((?:[^"\\]|\\.)*\bvitest\b(?:[^"\\]|\\.)*)"/.exec(readText(root, "package.json") ?? "")?.[1]?.replace(/\\"/g, '"') : undefined;
	const vitest = /\bvitest\b/.test(command) || !!script;
	const run = !vitest && /\.[cm]?tsx?$/.test(test.path) ? [builtFile(root, test.path), test.path].find((f) => f && existsSync(path.join(root, f))) : test.path;
	const at = name && run ? testCalled(readText(root, run) ?? "", name) : undefined;
	if (!at || !vitest && !/\bnode\s.*--test\b|\bnpm\b|\bpnpm\b|\byarn\b/.test(command)) return undefined;
	const base = realpathSync(root);
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-follow-"));
	const load = path.join(dir, "follow.cjs");
	writeFileSync(load, TRACE);
	const cfg = JSON.stringify({ root: base, file: path.join(base, run!), from: at.from, to: at.to, ...(vitest ? { vitest } : {}), out: path.join(dir, "calls.json"), room: patient ? 6 : 1 });
	let lost = false;
	return {
		command: `export KRONYX_FOLLOW='${cfg.replace(/'/g, "'\\''")}' NODE_OPTIONS="$NODE_OPTIONS --require=${load}"; ${vitest ? `npx vitest run${vitestOptions(script ?? command)} ${quoted(run!)} --pool=forks --no-file-parallelism -t ${quoted(name!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))}` : command}`,
		lost: () => lost,
		read: () => {
			lost = !existsSync(path.join(dir, "calls.json")) || existsSync(path.join(dir, "calls.json.late"));
			try {
				const calls = JSON.parse(readFileSync(path.join(dir, "calls.json"), "utf8")) as FollowedCall[];
				// A compiled file is shown by the lines it came from; a call without them is left out.
				const mapped = calls.flatMap((c): FollowedCall[] => {
					const own = (file: string, n: number) => sourceLine(root, file, n);
					const from = c.from === undefined ? undefined : own(run!, c.from)?.line;
					let written: string | undefined;
					const steps = c.steps.flatMap((s) => { const p = own(c.path, s.line); written ??= p?.path; return p ? [{ ...s, line: p.line }] : []; });
					const place = own(c.path, c.line);
					return steps.length ? [{ ...c, path: place?.path ?? written ?? c.path, line: place?.line ?? steps[0]!.line, steps, ...(from === undefined ? {} : { from }) }] : [];
				});
				return renderFollowed(mapped, test.line, (p) => readText(root, p), undefined, /^[ \t]*(?:(?:export|default|async|static|public|private|protected|override|function)\s+)*\*?(\w+)[ \t]*(?:<[^>\n]*>)?\([^;{}]*\)\s*(?::[^{;=]+)?\{/gm, cutAt(calls, { calls: 200, steps: 700 }) ?? (calls.reduce((n, c) => n + c.steps.length, 0) >= 650 ? "the record ends after about 700 lines" : undefined));
			} catch { return undefined; } finally { rmSync(dir, { recursive: true, force: true }); }
		},
	};
}
