/**
 * A command at its time limit (vscode-free): is it slow, or does it hang, and where? A slow one gets more time. One that
 * hangs is asked where it stands before it is ended, so the model reads a line of code and not "rerun with a higher
 * timeout". Each language knows how to ask its own process (`Language.standsAt`).
 */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import { LANGUAGES } from "../../languages";
import { isFetching } from "../../languages/fetch";
import { readText } from "../../languages/engine/read";
import type { StandFrame } from "../../languages/types";
import { FETCH_EXTRA_MS } from "./fetchRetry";
import { STUCK_MARK } from "./stuckMark";
import { workspaceFiles } from "./pathResolve";

/** Tests shorten these. */
export const STUCK_LOOKS = { everyMs: 5_000, silentMs: 60_000, workingMs: 20_000, sampleMs: 1_500 };

interface Proc { pid: number; parent: number; cpu: number; command: string }
const seconds = (t: string): number => { const [days, rest] = t.includes("-") ? t.split("-") as [string, string] : ["0", t]; return rest.split(":").reduce((n, p) => n * 60 + Number(p), 0) + Number(days) * 86_400; };

/** The process and everything it started. */
export const processTree = (pid: number): Promise<Proc[]> => new Promise((done) => {
	if (process.platform === "win32") return done([]);
	execFile("ps", ["-axo", "pid=,ppid=,time=,command="], { maxBuffer: 8_000_000, timeout: 5_000 }, (_e, out) => {
		const all = String(out).split("\n").flatMap((l): Proc[] => { const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l); return m ? [{ pid: Number(m[1]), parent: Number(m[2]), cpu: seconds(m[3]!), command: m[4]! }] : []; });
		const own = new Set([pid]);
		for (let more = true; more;) { more = false; for (const p of all) if (own.has(p.parent) && !own.has(p.pid)) { own.add(p.pid); more = true; } }
		done(all.filter((p) => own.has(p.pid)));
	});
});
const cpuOf = (ps: readonly Proc[]) => ps.reduce((n, p) => n + p.cpu, 0);

/** Ends a process with everything it started. */
export async function endTree(pid: number): Promise<void> {
	const all = await processTree(pid);
	const each = (sig: NodeJS.Signals) => { for (const p of all.length ? all : [{ pid }]) try { process.kill(p.pid, sig); } catch { /* gone */ } };
	each("SIGTERM");
	setTimeout(() => each("SIGKILL"), 1_500).unref();
}

/** Where the project's own code stands in a command that does not end, in words. */
async function standing(pid: number, root: string, output: () => string): Promise<string> {
	const before = await processTree(pid);
	await new Promise((r) => setTimeout(r, STUCK_LOOKS.sampleMs));
	const now = await processTree(pid);
	const busy = (p: Proc) => (p.cpu - (before.find((b) => b.pid === p.pid)?.cpu ?? p.cpu)) * 1000 > STUCK_LOOKS.sampleMs / 2;
	const base = (() => { try { return realpathSync(root); } catch { return root; } })();
	let files: string[] | undefined;
	// A frame names its file by the whole path, or by its bare name.
	const own = (f: StandFrame): StandFrame[] => {
		if (/(?:^|\/)(?:node_modules|site-packages|\.venv|venv)\//.test(f.path)) return [];
		if (path.isAbsolute(f.path)) { const rel = [root, base].map((r) => path.relative(r, f.path)).find((r) => !r.startsWith("..")); return rel ? [{ ...f, path: rel }] : []; }
		const found = (files ??= workspaceFiles(root)).filter((x) => x === f.path || x.endsWith(`/${f.path}`));
		return found.length === 1 ? [{ ...f, path: found[0]! }] : [];
	};
	let waits: string | undefined;
	// The last one started does the work; the ones above it wait for it.
	for (const p of [...now].sort((a, b) => Number(busy(b)) - Number(busy(a)) || b.pid - a.pid).slice(0, 6)) {
		for (const l of LANGUAGES) {
			const at = await l.standsAt?.(p.pid, p.command, output).catch(() => undefined);
			const frames = at?.frames.flatMap(own) ?? [];
			if (frames.length) {
				const said = frames.slice(0, 5).map((f, i) => `  ${i ? "called from " : ""}${f.path} line ${f.line}${f.name ? ` in ${f.name}` : ""}: \`${(readText(root, f.path)?.split("\n")[f.line - 1] ?? "").trim().slice(0, 160)}\``);
				return `${busy(p) ? "It was running all the time, so it is in a loop that does not end" : "It was waiting for something that does not come"}. It stood at:\n${said.join("\n")}`;
			}
			waits ??= at?.waitsFor;
		}
	}
	return waits ?? (now.some(busy) ? "It was running all the time and printed nothing." : "It was waiting, and none of the project's code was running.");
}

/** The output without what asking the process left in it. */
export const withoutAsking = (output: string): string => output.replace(/^(?:# )?(?:Debugger (?:listening on|ending on|attached)|For help, see: \S*inspector).*\n?/gm, "").trim();

/** Watches a command and ends it when it hangs or its time is up. `early`: a silent, idle one does not get its whole limit.
 *  `end` gets what there is to say. Returns a stop, which
 *  waits for a look that has begun: asking a process where it stands can be what ends it. */
export function watchCommand(o: { pid: number | undefined; root: string; limitMs: number; early: boolean; output: () => string; end: (why: string) => void }): () => Promise<void> {
	const began = Date.now();
	const last = began + o.limitMs * 2;
	let over = false, looking: Promise<void> | undefined, size = 0, grew = began, cpu = -1, idle = 0;
	let timer: NodeJS.Timeout;
	const finish = (why: "hangs" | "slow"): void => { looking ??= tell(why); };
	const tell = async (why: "hangs" | "slow") => {
		const after = Math.round((Date.now() - began) / 1000);
		const text = why === "slow" ? `It was still printing: it is slow, or it goes on for ever. Its last line: ${o.output().trim().split("\n").at(-1)?.slice(0, 200)}` : o.pid === undefined ? "" : await standing(o.pid, o.root, o.output).catch(() => "");
		over = true;
		o.end(`command timed out after ${after}s — killed.\n${STUCK_MARK}. ${text}]`);
	};
	const look = async () => {
		if (over) return;
		const t = Date.now(), n = o.output().length;
		if (n !== size) { size = n; grew = t; idle = 0; }
		if (n > 20_000_000) return finish("slow");
		if (t >= began + o.limitMs) {
			if (isFetching(o.output()) && t < began + o.limitMs + FETCH_EXTRA_MS) return next();
			const working = t - grew < STUCK_LOOKS.workingMs && size > 0;
			if (!working || t >= last) return finish(working ? "slow" : "hangs");
		} else if (o.early && o.pid !== undefined && t - grew >= STUCK_LOOKS.silentMs && !isFetching(o.output())) {
			const now = cpuOf(await processTree(o.pid));
			idle = cpu >= 0 && (now - cpu) * 1000 < STUCK_LOOKS.everyMs * 0.03 ? idle + 1 : 0;
			cpu = now;
			if (idle >= 2) return finish("hangs");
		}
		next();
	};
	const next = () => { if (over) return; timer = setTimeout(() => void look(), Math.max(10, Math.min(STUCK_LOOKS.everyMs, began + o.limitMs > Date.now() ? began + o.limitMs - Date.now() : STUCK_LOOKS.everyMs))); timer.unref(); };
	next();
	return async () => { clearTimeout(timer); if (looking) await looking; else over = true; };
}
