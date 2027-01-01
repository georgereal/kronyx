/**
 * Follows one failing Java test through the project's code (vscode-free). The test method runs on its own under the tracer
 * of `runTrace.ts`, with the classes the red run has just built. A test that reads the program's output shows only
 * "expected: <true> but was: <false>"; the record shows that the output was empty and where the run went (nemotron
 * excel-focus-r2: the same seven tests, red for twenty turns).
 */
import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { cutAt, renderFollowed, type FollowedCall } from "../engine/follow";
import { readText } from "../engine/read";
import { workspaceFiles } from "../../harness/tools/pathResolve";
import type { FollowPlan } from "../types";
import { classpathIndex } from "./classpathFacts";
import { LINE_HITS, readTrace, testTracePlan, type RunTrace } from "./runTrace";
import { stripComments } from "./javaSource";

/** Where Maven and Gradle put what they build. */
const BUILT = ["target/test-classes", "target/classes", "build/classes/java/test", "build/classes/java/main", "build/resources/test", "build/resources/main"];

/** A method with a body, in code without its comments. */
const METHOD = /^[ \t]*(?:(?:public|protected|private|static|final|synchronized|@\w+)\s+)*(?:<[^>\n]+>\s+)?[\w<>[\],.? ]+\s(\w+)[ \t]*\([^;{}]*\)\s*(?:throws[\w.,\s]+)?\{/gm;

const plain = (v: string): string => { const t = v.replace(/#\d+(?=[\],}]|$)/g, "").replace(/\belement\(s\)/g, "elements"); return t.length <= 140 ? t : `${t.slice(0, 95)} … ${t.slice(-40)}`; };
const valuesOf = (v: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/^\./, ""), plain(x)] as const).filter(([, x]) => x));

/** Pure: the record as calls of the project's code, and what the test's own variables held at the line that failed. */
export function followedCalls(t: RunTrace, test: { path: string; name: string; line: number }, sources: readonly string[]): { calls: FollowedCall[]; held: Record<string, string> } {
	const pathOf = (f: string) => sources.find((s) => s === f || s.endsWith(`/${f}`));
	const calls: FollowedCall[] = [];
	const open: Array<{ d: number; m: string; f: string; call?: FollowedCall }> = [];
	const held: Record<string, string> = {};
	let from: number | undefined;
	const leave = (depth: number) => { while (open.length && open.at(-1)!.d > depth) { const o = open.pop()!; if (o.call && o.call.threw === undefined) o.call.ended = true; } };
	const caught = [...(t.caught ?? [])];
	t.steps.forEach((s, i) => {
		// A call that is over is known from what runs next; one the error went through has thrown it.
		while (caught.length && caught[0]!.at <= i) {
			const c = caught.shift()!;
			const at = open.map((o) => o.m === c.m && o.f === c.f).lastIndexOf(true);
			if (at < 0) continue;
			for (const o of open.splice(at + 1)) if (o.call) { o.call.threw = plain(c.error); const last = o.call.steps.at(-1); if (last) last.threw = o.call.threw; }
			const step = open[at]!.call?.steps.at(-1);
			if (step) { step.threw = plain(c.error); step.caughtAt = c.l; }
		}
		if (/^Kronyx\w+\.java$/.test(s.f)) return;
		leave(s.d);
		const file = pathOf(s.f);
		if (!file) return;
		if (file === test.path) {
			if (s.m === test.name) from = s.l;
			if (s.m === test.name) for (const [k, v] of Object.entries(valuesOf(s.v))) if (s.l <= test.line) held[k] = v;
			return;
		}
		if (from === undefined || s.m === "<clinit>") return;
		let top = open.at(-1);
		if (!top || top.d < s.d || s.n) {
			if (top?.d === s.d) { open.pop(); if (top.call && top.call.threw === undefined) top.call.ended = true; }
			const params = Object.fromEntries(Object.entries(s.v).filter(([k]) => !k.startsWith(".")));
			const name = s.m === "<init>" ? `new ${s.c && /^[A-Za-z]/.test(s.c) ? s.c : path.basename(s.f, ".java")}` : s.m.startsWith("lambda$") ? "" : s.m;
			const call: FollowedCall | undefined = calls.length < 400 ? { path: file, name, line: s.l, from, args: valuesOf(params), steps: [] } : undefined;
			if (call) calls.push(call);
			open.push((top = { d: s.d, m: s.m, f: s.f, ...(call ? { call } : {}) }));
		} else {
			const last = top.call?.steps.at(-1);
			const set = valuesOf(s.v);
			if (last && Object.keys(set).length) last.set = { ...last.set, ...set };
		}
		if (top.call && top.call.steps.length < 300) top.call.steps.push({ line: s.l });
	});
	leave(-1);
	return { calls, held };
}

/** The tracer lets a line go after it ran `LINE_HITS` times, so that a loop over a large file ends. */
function cutShort(t: RunTrace, calls: readonly FollowedCall[]): string | undefined {
	const hits = new Map<string, number>();
	for (const s of t.steps) { const k = `${s.f}:${s.l}`; hits.set(k, (hits.get(k) ?? 0) + 1); }
	return [Math.max(0, ...hits.values()) >= LINE_HITS ? `each line is recorded the first ${LINE_HITS} times it runs` : undefined, cutAt(calls, { calls: 400, steps: 300 })].filter(Boolean).join(", and ") || undefined;
}

export async function followJava(root: string, _command: string, test: { path: string; name: string; line: number }, patient = false): Promise<FollowPlan | undefined> {
	const source = readText(root, test.path);
	if (!source || !/^[\w$]+$/.test(test.name)) return undefined;
	const pack = /^\s*package\s+([\w.]+)\s*;/m.exec(stripComments(source))?.[1];
	const base = realpathSync(root);
	// A project of several modules has its classes beside the module's own sources.
	const module = path.join(base, /^(.*?)(?:^|\/)src\//.exec(test.path)?.[1] ?? "");
	const built = BUILT.map((d) => path.join(module, d)).filter((d) => existsSync(d));
	if (!built.length) return undefined;
	const index = await Promise.race([classpathIndex(root).catch(() => undefined), new Promise<undefined>((r) => { setTimeout(() => r(undefined), 20_000).unref?.(); })]);
	if (!index) return undefined;
	const plan = await testTracePlan([...built, index.classpath].join(path.delimiter), [pack, path.basename(test.path, ".java")].filter(Boolean).join("."), test.name, patient);
	if (!plan) return undefined;
	let lost = false;
	return {
		command: plan.command,
		lost: () => lost,
		read: () => {
			const t = readTrace(plan.file);
			lost = !t;
			// It has to be the failure that was seen: on its own a test can pass, or fail for something else.
			const at = t && new RegExp(`\\(${path.basename(test.path).replace(/\./g, "\\.")}:(\\d+)\\)`).exec(t.err)?.[1];
			if (!t || !at || !t.err.includes(`.${test.name}(${path.basename(test.path)}:${test.line})`)) return undefined;
			const { calls, held } = followedCalls(t, test, workspaceFiles(root).filter((f) => f.endsWith(".java")));
			return renderFollowed(calls, test.line, (p) => readText(root, p), { path: test.path, line: test.line, values: held }, METHOD, cutShort(t, calls));
		},
	};
}
