/**
 * step-replay — replay a recorded run's model moves through TODAY's harness kernel (no API cost).
 *
 *   npm run step-replay -- <session.jsonl> [--fixture=<dir>] [--mode=resync|trajectory] [--run=<id>] [--from=<turn>] [--to=<turn>]
 *                          [--offer=get_type_api,...] [--out=<dir>] [--all-turns] [--keep-workspace]
 *
 * The scripted model returns each recorded response verbatim (same tool calls, same call ids); the
 * planner call returns the recorded sketch; the tool port serves each call's recorded result; the
 * verifier and research ports answer from the recording. With --fixture (the run's starting project),
 * the workspace is a temp copy whose files follow the run, so disk-reading gates (requirement checks,
 * spec protection, path resolution, reference probes) see what the run produced.
 *
 * Two modes:
 *  - resync (default): run today's harness on the recorded moves until it decides differently on some
 *    turn; record that divergence; then restart from the RECORDED history right after it (recover() +
 *    resume(), the production crash-resume path) and continue. Every divergence is judged in its real
 *    context, with no cascade. Caveat: steering rules keep some state in memory (VBR state, the
 *    edit-only read count); after a resync it is rebuilt from the log only — divergences in the first
 *    turns of a resynced segment are marked "warm-up" and are weaker evidence.
 *  - trajectory: one continuous run. Exact up to the first divergence; after it, the rows show what
 *    today's harness does to the SAME moves (the real model would have seen something else).
 *
 * A call the recording refused never ran, so it has no real output; the replay says so rather than
 * inventing one — except writes, which execute for real in the fixture copy.
 */
import { RECAP_SYSTEM } from "../src/context/adapters/harnessRecap";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ModelPort, ModelRequest, ModelResponse, SessionEvent, ToolCall, ToolPort, ToolSpec, VerifierPort } from "../src/harness/core/contracts";
import type { WorkspaceObserver } from "../src/harness/core/policies/workspace";
import { MemoryEventLog } from "../src/harness/core/eventLog";
import { HarnessLoop, type RunOutcome } from "../src/harness/core/loop";
import { resolveBehaviorProfile } from "../src/harness/behaviors";
import type { ResearchProvider } from "../src/harness/core/policies/research";
import { DEFERRED_TOOLS } from "../src/tools/dispatchTools";
import { createFileTools, noteShownLines } from "../src/tools/fileTools";
import { findSpecTestFiles } from "../src/harness/tools/specFiles";
import { createFsReferenceProbe } from "../src/harness/tools/referenceProbe";

type Ev = SessionEvent & { seq: number; runId?: string };
type Finished = { callId: string; name: string; ok: boolean; output: string };

const REFUSED = /^(Refused by|Blocked:|Refused:)/;
const PLANNER_SYSTEM = "You are the planner inside the Kronyx harness.";
const NO_RECORDING = "[step-replay: no recorded execution for this call — the recording refused it or never made it, so its real output is unknown]";
const WRITE_TOOLS = new Set(["write_file", "edit_file", "file_editor", "append_file", "insert_lines", "apply_patch", "replace_lines", "undo_edit"]);
/** Board tools, log_slice and ask_user are the harness's own — it offers them itself. */
const HARNESS_OWNED = /^(task_\w+|log_slice|ask_user)$/;
/** Notes from IDE-only ports whose answers the log does not record (symbol.probe keeps counts, not
 *  facts): excluded from the comparison and listed in the report as a known gap. */
const NOT_REPLAYABLE: ReadonlySet<string> = new Set(["implementation.symbol-facts"]);
/** Turns after a resync during which in-memory steering state is still rebuilding. */
const WARMUP_TURNS = 3;
const UNATTENDED_ANSWER = "No user is available — this is an automated eval run. Proceed with your best judgment using the workspace evidence; do not ask again unless genuinely blocked.";

export type ReplayMode = "resync" | "trajectory";
export interface ReplayOptions {
	runId?: string;
	/** The run's starting project: copied to a temp dir that becomes the workspace root. */
	fixture?: string;
	/** Tools to offer in addition to the recorded set (tools the production host offers today). */
	offer?: readonly string[];
	mode?: ReplayMode;
	/** Start at this recorded turn (1-based) from the recorded history before it; implies one segment. */
	from?: number;
	/** Stop feeding recorded turns after this one (1-based). */
	to?: number;
	/** Run-level overrides the recording ran with (eval job.json): input-token ceiling, turn cap. */
	job?: { inputTokenCeiling?: number; maxTurns?: number };
}

export interface CallOutcome { callId: string; name: string; kind: string }
export interface TurnRow {
	turn: number;
	calls: { original: CallOutcome[]; replay: CallOutcome[] };
	notes: { original: string[]; replay: string[] };
	tokens: { original?: number; replay?: number };
	status: { original: string[]; replay: string[] };
	differs: boolean;
	/** The difference changes what happened (a call's outcome or the run status) — the recorded history is
	 *  no longer valid after it, so resync mode restarts from the recording. Note-only differences don't. */
	decisive: boolean;
	/** Board entries whose status differs after this turn (recorded → replay), when they do. */
	board?: string;
	/** Divergence inside the warm-up window after a resync (in-memory rule state still rebuilding). */
	warmup?: boolean;
	/** Turn index where this row's segment resynced from recorded history. */
	segmentStart: number;
}
export interface ReplayResult {
	mode: ReplayMode;
	rows: TurnRow[];
	divergences: number[];
	outcome: { original: string; replay: string };
	summary: {
		refusals: { original: Record<string, number>; replay: Record<string, number> };
		notes: { original: Record<string, number>; replay: Record<string, number> };
		newlyAllowed: string[];
		/** Writes that succeeded in the recording and that today's tools refuse or fail (their real result is returned). */
		newlyRefusedWrites: string[];
		newlyRefused: string[];
		tokens: { original: number; replay: number };
	};
	replayEvents: SessionEvent[];
	workspace?: string;
	recordedTurns: number;
	segments: number;
}

/** Outcome class of one finished call: ok / fail / refused(rule) / blocked. */
export function outcomeKind(f: { ok: boolean; output: string } | undefined): string {
	if (!f) return "not-run";
	const m = /^Refused by ([\w.-]+)/.exec(f.output);
	if (m) return `refused(${m[1]})`;
	if (/^(Blocked:|Refused:)/.test(f.output)) return "blocked";
	if (f.output.startsWith("[step-replay:")) return "no-recording";
	return f.ok ? "ok" : "fail";
}

/** The raw tool result inside a recorded output the harness rewrote after execution. */
export function rawToolResult(f: Finished): { ok: boolean; output: string } {
	const marker = "\n\n[original command output follows]\n";
	if (f.output.startsWith("exit 1\nREQUIREMENT NOT MET") && f.output.includes(marker)) {
		const raw = f.output.slice(f.output.indexOf(marker) + marker.length).replace(/\n\[open step on the board: "[^"]*"\]$/, "");
		return { ok: true, output: raw };
	}
	return { ok: f.ok, output: f.output };
}

export const readEvents = (file: string): Ev[] => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev);

type Turn = { requestSeq: number; response: Extract<SessionEvent, { type: "model.response" }>; notes: string[]; status: string[]; finished: Finished[]; tokens?: number; board?: string };

/** Per main model turn: its request seq, the response, and the notes/status/results until the next response. */
export function turnsOf(events: readonly Ev[], from = 0): Turn[] {
	const turns: Turn[] = [];
	let pendingTokens: number | undefined;
	let pendingRequest = -1;
	// Board state (task and step statuses) as of the end of each turn — the ledger the next move acts on.
	const board = new Map<string, string>();
	const snapshot = () => [...board.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(" ");
	// Events before `from` (a resync's preloaded prefix) seed the board only — the turns start after them.
	for (const [i, e] of events.entries()) {
		if (i < from) {
			if (e.type === "model.response") continue;
		} else if (e.type === "model.response" && turns.length) turns[turns.length - 1]!.board = snapshot();
		if (e.type === "task.created") {
			const t = (e as { task: { id: string; status: string; steps: { id: string; status: string }[] } }).task;
			board.set(t.id, t.status);
			for (const st of t.steps) board.set(`${t.id}.${st.id}`, st.status);
		} else if (e.type === "task.updated") board.set((e as { id: string }).id, (e as { to: string }).to);
		else if (e.type === "step.updated") board.set(`${(e as { taskId: string }).taskId}.${(e as { stepId: string }).stepId}`, (e as { to: string }).to);
		else if (e.type === "step.added") { const x = e as { taskId: string; step: { id: string; status: string } }; board.set(`${x.taskId}.${x.step.id}`, x.step.status); }
		if (i < from) continue;
		if (e.type === "context.manifest") {
			const m = (e as unknown as { manifest: { purpose?: string; inputTokenCount?: number } }).manifest;
			if (m.purpose !== "planning" && m.purpose !== "recap") pendingTokens = m.inputTokenCount;
		} else if (e.type === "model.request") {
			const purpose = (e as { purpose?: string }).purpose;
			if (purpose !== "planning" && purpose !== "recap") pendingRequest = e.seq;
		} else if (e.type === "model.response") {
			turns.push({ requestSeq: pendingRequest, response: e as never, notes: [], status: [], finished: [], ...(pendingTokens !== undefined ? { tokens: pendingTokens } : {}) });
			pendingTokens = undefined;
		} else if (turns.length) {
			const t = turns[turns.length - 1]!;
			if (e.type === "steer.note") t.notes.push((e as { rule?: string }).rule ?? "note");
			else if (e.type === "run.status") {
				const s = e as { status: string; reason?: string };
				// Resync bookkeeping (recover pauses a running log; resume marks it running) is not a decision.
				if (s.status !== "running" && s.reason !== "recovered") t.status.push(`${s.status}${s.reason ? `: ${s.reason.slice(0, 80)}` : ""}`);
			} else if (e.type === "loop.verdict" && (e as { level?: string }).level !== "none") t.notes.push(`loop.${(e as { level: string }).level}`);
			else if (e.type === "stop.refused") t.notes.push("stop.refused");
			else if (e.type === "user.question") t.notes.push("user.question");
			else if (e.type === "tool.finished") t.finished.push(e as unknown as Finished);
		}
	}
	if (turns.length) turns[turns.length - 1]!.board = snapshot();
	return turns;
}

/** The planner's sketch, rebuilt from the task.created events the recording made before its first model turn. */
function plannerJson(events: readonly Ev[]): string {
	const firstTurn = events.find((e) => e.type === "model.response")?.seq ?? Number.POSITIVE_INFINITY;
	const tasks = events
		.filter((e) => e.type === "task.created" && e.seq < firstTurn)
		.map((e) => (e as unknown as { task: { id: string; title: string; acceptance: unknown; dependsOn?: string[]; steps: { id: string; text: string; signal?: unknown }[] } }).task)
		.map((t) => ({ id: t.id, title: t.title, acceptance: t.acceptance, dependsOn: t.dependsOn ?? [], steps: t.steps.map((s) => ({ id: s.id, text: s.text, ...(s.signal ? { signal: s.signal } : {}) })) }));
	return JSON.stringify({ tasks });
}

const rewriteRoot = <T>(value: T, from: string | undefined, to: string | undefined): T =>
	from && to && from !== to && value !== undefined ? (JSON.parse(JSON.stringify(value).split(from).join(to)) as T) : value;

const canonical = (name: string, input: unknown): string => `${name}|${JSON.stringify(input)}`;

const kindsFor = (fin: readonly Finished[], calls: readonly ToolCall[]): CallOutcome[] =>
	calls.map((c) => ({ callId: c.callId, name: c.name, kind: outcomeKind(fin.find((f) => f.callId === c.callId)) }));

/** "t1.s2: pending → done, x3: — → in_progress" for the entries that differ. */
function diffBoards(a: string, b: string): string {
	const parse = (x: string) => new Map(x.split(" ").filter(Boolean).map((kv) => kv.split("=") as [string, string]));
	const ma = parse(a);
	const mb = parse(b);
	return [...new Set([...ma.keys(), ...mb.keys()])].sort().filter((k) => ma.get(k) !== mb.get(k)).map((k) => `${k}: ${ma.get(k) ?? "—"} → ${mb.get(k) ?? "—"}`).join(", ");
}

/** One turn compared: recorded vs replayed decisions. */
function compareTurn(index: number, o: Turn | undefined, r: Turn | undefined, segmentStart: number): TurnRow {
	const oc = kindsFor(o?.finished ?? [], (o?.response.toolCalls ?? []) as ToolCall[]);
	const rc = kindsFor(r?.finished ?? [], (r?.response.toolCalls ?? []) as ToolCall[]);
	const on = [...(o?.notes ?? [])].filter((x) => !NOT_REPLAYABLE.has(x)).sort();
	const rn = [...(r?.notes ?? [])].filter((x) => !NOT_REPLAYABLE.has(x)).sort();
	const os = o?.status ?? [];
	const rs = r?.status ?? [];
	const boardDiff = !!o && !!r && o.board !== undefined && r.board !== undefined && o.board !== r.board ? diffBoards(o.board, r.board) : undefined;
	const decisive = !o || !r || !!boardDiff || JSON.stringify(oc.map((c) => c.kind)) !== JSON.stringify(rc.map((c) => c.kind)) || JSON.stringify(os.map((s) => s.split(":")[0])) !== JSON.stringify(rs.map((s) => s.split(":")[0]));
	const differs = decisive || JSON.stringify(on) !== JSON.stringify(rn);
	return {
		turn: index + 1,
		calls: { original: oc, replay: rc },
		notes: { original: on, replay: rn },
		tokens: { ...(o?.tokens !== undefined ? { original: o.tokens } : {}), ...(r?.tokens !== undefined ? { replay: r.tokens } : {}) },
		status: { original: os, replay: rs },
		differs,
		decisive,
		...(boardDiff ? { board: boardDiff } : {}),
		...(differs && segmentStart > 0 && index - segmentStart < WARMUP_TURNS ? { warmup: true } : {}),
		segmentStart: segmentStart + 1,
	};
}

export async function replayRun(all: readonly Ev[], opts: ReplayOptions = {}): Promise<ReplayResult> {
	const mode = opts.mode ?? "resync";
	const runId = opts.runId ?? (all.find((e) => e.type === "run.status") as Ev | undefined)?.runId ?? "";
	const events = all.filter((e) => e.runId === runId);
	const turns = turnsOf(events);
	const system = (events.find((e) => e.type === "run.system") as { text?: string } | undefined)?.text ?? "";
	const input = events.find((e) => e.type === "user.input") as { text: string; prompt?: string } | undefined;
	const control = (events.find((e) => e.type === "harness.control") as { control?: { autonomy?: string } } | undefined)?.control;
	const manifest = (events.find((e) => e.type === "context.manifest") as unknown as { manifest?: { providerId?: string; modelId?: string; contextWindow?: { tokens: number; source: string } } } | undefined)?.manifest;
	const recordedRoot = /Workspace root: (\S+)/.exec(system)?.[1];
	const firstRequest = events.find((x) => x.type === "model.request")?.seq ?? 0;
	// Older logs do not record the planner's request; the plan.start note or a sketch created before the first turn proves planning ran.
	// A facts-first recording (run.facts) started through the same plan path, without a planner call.
	const planned = events.some((e) => e.type === "run.facts" || (e.type === "model.request" && (e as { purpose?: string }).purpose === "planning") || (e.type === "steer.note" && (e as { rule?: string }).rule === "plan.start") || (e.type === "task.created" && e.seq < (events.find((x) => x.type === "model.response")?.seq ?? 0)));
	const startNotes = events.filter((e) => e.type === "steer.note" && (e as { rule?: string }).rule === "harness.step" && e.seq < firstRequest).map((e) => String((e as { text?: string }).text ?? ""));

	// One workspace for the whole replay; each segment rebuilds it to the recorded state at its start.
	const workspace = opts.fixture ? mkdtempSync(path.join(tmpdir(), "kronyx-step-replay-")) : undefined;
	const root = workspace ?? recordedRoot ?? "/nonexistent-step-replay-root";
	const resetWorkspace = () => {
		if (!workspace || !opts.fixture) return;
		rmSync(workspace, { recursive: true, force: true });
		mkdirSync(workspace, { recursive: true });
		cpSync(opts.fixture, workspace, { recursive: true, filter: (src) => { const rel = path.relative(opts.fixture!, src); return rel === "" || !/(^|[\\/])(node_modules|\.git|target|build|dist)([\\/]|$)/.test(rel); } });
	};
	const fileTools = workspace ? new Map(createFileTools({ root: workspace } as never).map((t) => [t.name, t])) : new Map<string, never>();
	const runWrite = async (name: string, input: unknown): Promise<{ ok: boolean; output: string }> => {
		// replace_lines writes only lines the model was shown. Replay answers reads from the recording, so nothing
		// registers them: the recorded call's own range stands in (r19 T15 never ran for real before this).
		if (name === "replace_lines" && workspace) {
			const i = input as { path?: string; start_line?: number; end_line?: number };
			if (i.path && Number.isInteger(i.start_line) && Number.isInteger(i.end_line)) noteShownLines(workspace, i.path, i.start_line!, i.end_line!);
		}
		try {
			return { ok: true, output: String(await (fileTools.get(name) as unknown as { execute: (i: unknown, c: unknown) => Promise<unknown> }).execute(input, {})) };
		} catch (err) {
			return { ok: false, output: err instanceof Error ? err.message : String(err) };
		}
	};

	// Recorded tool results: by call id, and by (name, input) for calls the harness itself makes with fresh ids.
	const finishedById = new Map<string, Finished>();
	const byInput = new Map<string, Finished[]>();
	const requested = new Map<string, unknown>();
	for (const e of events) {
		if (e.type === "tool.requested") requested.set((e as { callId: string }).callId, rewriteRoot((e as { input?: unknown }).input, recordedRoot, root));
		if (e.type === "tool.finished") {
			const f = e as unknown as Finished;
			finishedById.set(f.callId, f);
			if (REFUSED.test(f.output)) continue;
			const key = canonical(f.name, requested.get(f.callId));
			byInput.set(key, [...(byInput.get(key) ?? []), f]);
		}
	}
	const executedInRecording = (f: Finished | undefined) => !!f && !REFUSED.test(f.output) && !f.output.startsWith("The current content of ");
	// Every tool any recorded main request offered: hosts change the offered set mid-run (deferred tools,
	// late-registered integrations), and a tool offered only later must still exist in the replay.
	const recordedTools = [...new Set(events.filter((e) => e.type === "model.request" && (e as { purpose?: string }).purpose !== "planning").flatMap((e) => ((e as { tools?: unknown[] }).tools ?? []).filter((t): t is string => typeof t === "string")))];
	const offered = [...new Set([...recordedTools, ...(opts.offer ?? [])])].filter((t) => !HARNESS_OWNED.test(t));
	const specs: ToolSpec[] = offered.map((name) => ({ name, description: `${name} (step-replay)`, inputSchema: { type: "object" } }));
	// A recording made without the facts-first start began on a planner sketch; its moves answer that board, so the
	// replay starts the same way (facts-first only when the recording itself started with run.facts).
	const recordedFacts = events.some((e) => e.type === "run.facts");
	const withRecordedStart = <B extends { control?: { planning: { factsFirst?: "on" | "off" } } }>(b: B): B =>
		b.control ? { ...b, control: { ...b.control, planning: { ...b.control.planning, factsFirst: recordedFacts ? "on" : "off" } } } : b;
	// The recorded plan answered another request and cannot be sent again: it goes on the board, as it did then.
	const behaviorFor = () => withRecordedStart({ planReview: "off" as const, looks: "off" as const, ...resolveBehaviorProfile({
		providerId: manifest?.providerId ?? "replay",
		modelId: manifest?.modelId ?? "replay",
		...(manifest?.contextWindow ? { contextWindow: manifest.contextWindow.tokens, contextWindowSource: manifest.contextWindow.source === "catalog" ? "catalog" : "settings" } : {}),
		// Only current tier names: pre-PLAN-025 cells recorded legacy names ("lean") the matrix no longer has.
		...(control?.autonomy && /^l[0-3]-/.test(control.autonomy) ? { autonomy: control.autonomy as never, autonomySource: "run" as never } : {}),
	}), ...(opts.job?.inputTokenCeiling ? { inputTokenCeiling: opts.job.inputTokenCeiling } : {}) });
	const specFiles = workspace ? (resetWorkspace(), await findSpecTestFiles(workspace)) : undefined;
	const plan = plannerJson(events);
	const recaps = events.filter((e) => e.type === "context.recap").map((e) => String((e as { text?: string }).text ?? ""));
	const newlyAllowed: string[] = [];
	const newlyRefusedWrites: string[] = [];
	const rows: TurnRow[] = [];
	const divergences: number[] = [];
	let lastReplayEvents: SessionEvent[] = [];
	let lastOutcome = "unknown";
	let segments = 0;

	/** Runs today's harness from recorded turn `start` (0 = the run's beginning). Stops at the first
	 *  divergence in resync mode. Returns the index of the last turn it compared. */
	const segment = async (start: number): Promise<number> => {
		segments++;
		// Workspace = fixture + the writes the recording executed before `start`.
		resetWorkspace();
		if (workspace) {
			for (const t of turns.slice(0, start)) {
				for (const c of (t.response.toolCalls ?? []) as ToolCall[]) {
					if (WRITE_TOOLS.has(c.name) && fileTools.has(c.name) && executedInRecording(finishedById.get(c.callId))) await runWrite(c.name, rewriteRoot(c.input, recordedRoot, root));
				}
			}
		}
		const log = new MemoryEventLog(() => 0);
		const prefixEnd = start > 0 ? turns[start]!.requestSeq : 0;
		if (start > 0) for (const e of all.filter((x) => x.seq < prefixEnd)) {
			const { seq: _s, at: _a, ...rest } = rewriteRoot(e, recordedRoot, root) as Ev & { at?: number };
			await log.append(rest as never);
		}
		const prefixLen = (await log.read()).length;
		const verifierResults = events.filter((e) => e.type === "verifier.result" && e.seq >= prefixEnd) as unknown as { command?: string; ok: boolean; detail: string }[];
		const verifier: VerifierPort = {
			async check(task) {
				const command = task.acceptance.kind === "command" ? task.acceptance.command : "";
				const i = verifierResults.findIndex((v) => rewriteRoot(v.command ?? "", recordedRoot, root) === command);
				if (i < 0) {
					// Today's harness runs acceptance checks the recording didn't (harness-run acceptance): answer
					// with the latest recorded execution of the same command up to this point in the run.
					const cutoff = turns[Math.max(0, next - 1)]?.response.seq ?? Number.POSITIVE_INFINITY;
					const same = events.filter((e) => e.type === "tool.finished" && e.seq <= cutoff + 50 && /run_command|start_process/.test((e as { name?: string }).name ?? "")).map((e) => e as unknown as Finished & { seq: number })
						.filter((f) => !REFUSED.test(f.output) && String((requested.get(f.callId) as { command?: string } | undefined)?.command ?? "").replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim() === command.replace(/^\s*cd\s+\S+\s*&&\s*/, "").trim())
						.at(-1);
					if (same) return { ok: same.ok, detail: `${same.ok ? "passed" : "failed"}: ${command}\n${same.output.slice(0, 2000)}` };
					return { ok: false, detail: `[step-replay: no recorded verification for \`${command}\`]` };
				}
				const [v] = verifierResults.splice(i, 1);
				return { ok: v!.ok, detail: v!.detail };
			},
		};
		// The harness's own post-edit build (`harness.check`) is answered from the recording, in order, like the
		// verifier. Without it a green build that closed a step in the recording never happens in replay (nemotron
		// r36-b T10: t1.s1 closed at seq 109 on the harness's passing build, and the replay reopened it).
		const buildQueue = events.filter((e) => e.type === "harness.check" && e.seq >= prefixEnd) as unknown as { check?: string; ok: boolean; command?: string; output?: string }[];
		const postEditCheck = async () => {
			const b = buildQueue.shift();
			if (!b || b.check !== "build") return undefined;
			return { ok: b.ok, output: b.output ?? "", ...(b.command ? { command: b.command } : {}) };
		};
		const researchQueue = events.filter((e) => e.type === "research.facts" && e.seq >= prefixEnd) as unknown as { facts: string; citations: string[]; source: "web" | "none" }[];
		const research: ResearchProvider = { async research() { const r = researchQueue.shift(); return r ? { facts: r.facts, citations: r.citations, source: r.source } : undefined; } };
		// Workspace observations are answered from the recording: a virtual tree of the recorded
		// `workspace.changed` facts. A call's changes apply when that call is answered; changes no call
		// explains apply when the next model turn is requested (one observation later than live — note-only).
		// Paths never recorded as changed hold a stable hash, so they never read as changed.
		type Change = { path: string; kind: string; hash?: string; content?: string };
		const observed = events.filter((e) => e.type === "workspace.changed") as unknown as { seq: number; callId?: string; changes: Change[] }[];
		const virtual = new Map<string, { hash: string | null; content?: string }>();
		const applyChanges = (changes: Change[]) => {
			for (const c of changes) virtual.set(c.path, c.kind === "deleted" ? { hash: null } : { hash: c.hash ?? "changed", ...(c.content !== undefined ? { content: c.content } : {}) });
		};
		for (const o of observed) if (o.seq < prefixEnd) applyChanges(o.changes);
		const pendingByCall = new Map(observed.filter((o) => o.seq >= prefixEnd && o.callId).map((o) => [o.callId!, o.changes] as const));
		const pendingExternal = observed.filter((o) => o.seq >= prefixEnd && !o.callId);
		const workspaceObserver: WorkspaceObserver = {
			async observe(paths, max) {
				return paths.map((p) => {
					const v = virtual.get(p);
					if (!v) return { path: p, exists: true, hash: "recorded-base" };
					if (v.hash === null) return { path: p, exists: false };
					return { path: p, exists: true, hash: v.hash, ...(v.content !== undefined && v.content.length <= max ? { content: v.content } : {}) };
				});
			},
			async dirty() {
				return [...virtual.keys()];
			},
		};
		const tools: ToolPort = {
			specs: () => specs,
			deferredNames: () => DEFERRED_TOOLS,
			async execute(name, input, callId) {
				const rec = callId ? finishedById.get(callId) : undefined;
				const recordedChanges = callId ? pendingByCall.get(callId) : undefined;
				if (recordedChanges) {
					applyChanges(recordedChanges);
					pendingByCall.delete(callId!);
				}
				if (WRITE_TOOLS.has(name) && fileTools.has(name)) {
					const real = await runWrite(name, input);
					// A recorded write that succeeded keeps its recorded result. A recorded write that FAILED
					// is re-run for real: the failure is what a tool fix changes, and the recording cannot show it
					// (measured 2026-12-18: r15's camelCase edits replayed the old "edits is missing" error).
					if (executedInRecording(rec) && rec!.ok) {
						if (real.ok) return rawToolResult(rec!);
						// Today's tool refuses what the recording applied (r18 T8: an old_text cut at a quote that doubled the
						// line's tail): its result is what today's model would see, and the file stays as today's tool left it.
						if (callId) newlyRefusedWrites.push(`${name} ${callId.slice(-8)}: ${real.output.split("\n")[0]!.slice(0, 200)}`);
						return real;
					}
					if (callId && !(executedInRecording(rec) && rec!.ok)) newlyAllowed.push(`${name} ${callId.slice(-8)} (ran for real in the fixture copy: ${real.ok ? "ok" : "failed"})`);
					return real;
				}
				if (executedInRecording(rec)) return rawToolResult(rec!);
				const same = byInput.get(canonical(name, input))?.[0];
				if (same) return rawToolResult(same);
				if (callId && rec) newlyAllowed.push(`${name} ${callId.slice(-8)} (no recorded output)`);
				return { ok: false, output: NO_RECORDING };
			},
		};

		let next = start;
		let stopped = false;
		const abort = new AbortController();
		const diverged = async (): Promise<boolean> => {
			if (mode !== "resync") return false;
			const mine = turnsOf((await log.read()) as Ev[], prefixLen);
			const j = mine.length - 1;
			if (j < 0) return false;
			return compareTurn(start + j, turns[start + j], mine[j], start).decisive;
		};
		const model: ModelPort = {
			async complete(req: ModelRequest): Promise<ModelResponse> {
				if (req.system.startsWith(PLANNER_SYSTEM)) return { text: plan, toolCalls: [] };
				// A plan turn offers no tools either: its recorded reply is a turn of the model.
				if (req.system === RECAP_SYSTEM) return { text: recaps.shift() ?? "Recap unavailable in replay.", toolCalls: [] };
				if (stopped || (next > start && (await diverged())) || next >= Math.min(turns.length, opts.to ?? turns.length)) {
					stopped = true;
					abort.abort();
					return { text: "", toolCalls: [] };
				}
				while (pendingExternal.length && pendingExternal[0]!.seq < (turns[next]?.requestSeq ?? Number.POSITIVE_INFINITY)) applyChanges(pendingExternal.shift()!.changes);
				const r = turns[next++]!.response;
				return {
					text: r.text ?? "",
					toolCalls: rewriteRoot((r.toolCalls ?? []) as ToolCall[], recordedRoot, root),
					...(r.usage ? { usage: r.usage } : {}),
					...((r as { reasoning?: string }).reasoning ? { reasoning: (r as { reasoning?: string }).reasoning } : {}),
				};
			},
		};
		const loop = new HarnessLoop({
			runId, log, model, tools, verifier, research, postEditCheck,
			behavior: behaviorFor(),
			workspaceRoot: root,
			writable: true,
			system: rewriteRoot(system, recordedRoot, root),
			answerQuestion: async () => UNATTENDED_ANSWER,
			...(workspace ? { referenceProbe: createFsReferenceProbe(workspace) } : {}),
			// Only recordings that observed their workspace replay observations: a pre-observer log must
			// replay exactly as recorded, with command-text inference alone.
			...(observed.length ? { workspaceObserver } : {}),
			onTurnLimit: async () => true,
			onSteerAsk: async () => true,
			limits: { maxTurns: 10_000 },
			signal: abort.signal,
			...(specFiles?.length ? { specFiles } : {}),
		} as never);
		let outcome: RunOutcome | undefined;
		try {
			if (start === 0) {
				const prompt = input?.prompt ?? input?.text ?? "";
				const context = input?.prompt && input.text.endsWith(input.prompt) ? input.text.slice(0, input.text.length - input.prompt.length).replace(/\n\n$/, "") : undefined;
				outcome = await loop.run(rewriteRoot(prompt, recordedRoot, root), rewriteRoot(context, recordedRoot, root), undefined, { plan: planned, ...(startNotes.length ? { notes: startNotes } : {}) });
			} else {
				await loop.recover();
				outcome = await loop.resume();
			}
			// The recorded run was resumed after each pause (eval jobs resume unattended): follow it.
			while (outcome && outcome.status === "paused" && next < turns.length && !stopped) outcome = await loop.resume();
		} catch (err) {
			lastOutcome = `threw: ${err instanceof Error ? err.message : String(err)}`;
		}
		if (outcome) lastOutcome = `${outcome.status}${"reason" in outcome && outcome.reason ? `: ${String(outcome.reason).slice(0, 100)}` : ""}`;
		const replayed = turnsOf((await log.read()) as Ev[], prefixLen);
		lastReplayEvents = (await log.read()).slice(prefixLen);
		let last = start - 1;
		for (let j = 0; j < replayed.length; j++) {
			const row = compareTurn(start + j, turns[start + j], replayed[j], start);
			rows.push(row);
			last = start + j;
			if (row.decisive) {
				divergences.push(row.turn);
				if (mode === "resync") break;
			}
		}
		return last;
	};

	let start = Math.max(0, (opts.from ?? 1) - 1);
	while (start < Math.min(turns.length, opts.to ?? turns.length)) {
		const last = await segment(start);
		if (mode === "trajectory" || opts.from !== undefined) break;
		start = Math.max(last + 1, start + 1);
	}

	const count = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});
	const refusals = (side: "original" | "replay") => count(rows.flatMap((r) => r.calls[side].map((c) => c.kind)).filter((k) => k.startsWith("refused") || k === "blocked"));
	const notes = (side: "original" | "replay") => count(rows.flatMap((r) => r.notes[side]));
	const isRefusal = (k?: string) => !!k && (k.startsWith("refused") || k === "blocked");
	const newlyRefused = rows.flatMap((r) => r.calls.replay.filter((c, i) => isRefusal(c.kind) && !isRefusal(r.calls.original[i]?.kind)).map((c) => `T${r.turn} ${c.name} → ${c.kind}${r.warmup ? " (warm-up)" : ""}`));
	const lastStatus = (evs: readonly SessionEvent[]) => {
		const s = [...evs].reverse().find((e) => e.type === "run.status") as { status: string; reason?: string } | undefined;
		return s ? `${s.status}${s.reason ? `: ${s.reason.slice(0, 100)}` : ""}` : "unknown";
	};
	return {
		mode,
		rows,
		divergences,
		outcome: { original: lastStatus(events), replay: lastOutcome },
		summary: {
			refusals: { original: refusals("original"), replay: refusals("replay") },
			notes: { original: notes("original"), replay: notes("replay") },
			newlyAllowed,
			newlyRefusedWrites,
			newlyRefused,
			tokens: { original: rows.reduce((a, r) => a + (r.tokens.original ?? 0), 0), replay: rows.reduce((a, r) => a + (r.tokens.replay ?? 0), 0) },
		},
		replayEvents: lastReplayEvents,
		...(workspace ? { workspace } : {}),
		recordedTurns: turns.length,
		segments,
	};
}

/** Markdown report: summary deltas, then the turns where the harness decided differently. */
export function renderReplay(file: string, r: ReplayResult, allTurns = false): string {
	const k = (n: number) => `${(n / 1000).toFixed(1)}k`;
	const delta = (a: Record<string, number>, b: Record<string, number>) =>
		[...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((x) => (a[x] ?? 0) !== (b[x] ?? 0)).map((x) => `| ${x} | ${a[x] ?? 0} | ${b[x] ?? 0} |`);
	const out: string[] = [];
	out.push(`# step-replay (${r.mode}): ${file}`, "");
	const warm = r.rows.filter((x) => x.differs && x.warmup).length;
	out.push(r.mode === "resync"
		? `Recorded turns ${r.recordedTurns}; ${r.divergences.length} decisive divergence(s) (a call's outcome or the run status changed — each judged in its real recorded context, then resynced; ${r.segments} segment(s)) and ${r.rows.filter((x) => x.differs && !x.decisive).length} note-only difference(s)${warm ? `; ${warm} difference(s) fall in a post-resync warm-up window (weaker evidence)` : ""}.`
		: `Recorded turns ${r.recordedTurns}. ${r.divergences.length ? `First divergence **T${r.divergences[0]}**; later rows show what today's harness does to the same moves (the real model may have moved differently).` : "Same decisions on every turn."}`, "");
	out.push(`- Outcome — recorded: ${r.outcome.original}`, `- Outcome — replay (last segment): ${r.outcome.replay}`);
	out.push(`- Context tokens over compared turns — recorded ${k(r.summary.tokens.original)}, replay ${k(r.summary.tokens.replay)}`);
	out.push(r.workspace ? "- Workspace: fixture copy with the run's writes applied" : "- No --fixture: disk-reading gates saw an empty workspace.");
	out.push(`- Not replayed (IDE language-server probe; the log keeps counts, not facts): ${[...NOT_REPLAYABLE].join(", ")}`, "");
	const ref = delta(r.summary.refusals.original, r.summary.refusals.replay);
	out.push("## Refusals that changed", "", ...(ref.length ? ["| refusal | recorded | replay |", "|---|---|---|", ...ref] : ["(none)"]), "");
	const nt = delta(r.summary.notes.original, r.summary.notes.replay);
	out.push("## Notes that changed", "", ...(nt.length ? ["| note | recorded | replay |", "|---|---|---|", ...nt] : ["(none)"]), "");
	if (r.summary.newlyRefusedWrites?.length) out.push("## Writes the recording applied that today's tools refuse", "", ...r.summary.newlyRefusedWrites.map((x) => `- ${x}`), "");
	if (r.summary.newlyAllowed.length) out.push("## Calls the recording refused that today's harness lets run", "", ...r.summary.newlyAllowed.map((x) => `- ${x}`), "");
	if (r.summary.newlyRefused.length) out.push("## Calls today's harness refuses that the recording ran", "", ...r.summary.newlyRefused.slice(0, 40).map((x) => `- ${x}`), "");
	out.push(`## ${allTurns ? "All compared turns" : "Turns that differ"}`, "", "| turn | calls (recorded → replay) | notes recorded | notes replay | status | ctx tokens |", "|---|---|---|---|---|---|");
	for (const row of r.rows) {
		if (!allTurns && !row.differs) continue;
		const calls = row.calls.original.map((c, i) => {
			const rep = row.calls.replay[i]?.kind ?? "—";
			return c.kind === rep ? `${c.name}: ${c.kind}` : `${c.name}: **${c.kind} → ${rep}**`;
		}).join("<br>") || "—";
		const status = [...row.status.original.map((s) => `rec ${s}`), ...row.status.replay.map((s) => `rep ${s}`), ...(row.board ? [`board ${row.board}`] : [])].join("<br>");
		const tag = `${row.decisive ? " **decisive**" : ""}${row.warmup ? ` (warm-up after resync at T${row.segmentStart})` : ""}`;
		out.push(`| ${row.turn}${tag} | ${calls} | ${row.notes.original.join(", ") || "—"} | ${row.notes.replay.join(", ") || "—"} | ${status} | ${row.tokens.original !== undefined ? k(row.tokens.original) : "—"} → ${row.tokens.replay !== undefined ? k(row.tokens.replay) : "—"} |`);
	}
	return out.join("\n");
}

async function main(): Promise<void> {
	const file = process.argv[2];
	if (!file || file.startsWith("--")) {
		console.error("usage: step-replay <session.jsonl> [--fixture=<dir>] [--mode=resync|trajectory] [--run=<id>] [--offer=a,b] [--out=<dir>] [--all-turns] [--keep-workspace]");
		process.exit(2);
	}
	const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const fixture = arg("fixture");
	if (fixture && !existsSync(fixture)) {
		console.error(`step-replay: fixture ${fixture} does not exist`);
		process.exit(2);
	}
	const mode = (arg("mode") ?? "resync") as ReplayMode;
	const from = arg("from") ? Number(arg("from")) : undefined;
	const to = arg("to") ? Number(arg("to")) : undefined;
	// An eval cell keeps job.json beside session.jsonl: the run-level overrides it ran with.
	const jobPath = path.join(path.dirname(file), "job.json");
	const job = existsSync(jobPath) ? (JSON.parse(readFileSync(jobPath, "utf8")) as { inputTokenCeiling?: number; maxTurns?: number }) : undefined;
	const result = await replayRun(readEvents(file), { ...(job ? { job: { ...(job.inputTokenCeiling ? { inputTokenCeiling: job.inputTokenCeiling } : {}), ...(job.maxTurns ? { maxTurns: job.maxTurns } : {}) } } : {}), runId: arg("run"), fixture, mode, ...(from ? { from } : {}), ...(to ? { to } : {}), offer: arg("offer")?.split(",").filter(Boolean) ?? ["get_type_api"] });
	const report = renderReplay(file, result, process.argv.includes("--all-turns"));
	const outDir = arg("out");
	if (outDir) {
		mkdirSync(outDir, { recursive: true });
		writeFileSync(path.join(outDir, `step-replay-${mode}.md`), report);
		writeFileSync(path.join(outDir, `step-replay-${mode}.json`), JSON.stringify({ ...result, replayEvents: undefined }, null, 1));
		writeFileSync(path.join(outDir, `step-replay-${mode}-last-segment.jsonl`), result.replayEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
		console.log(`wrote ${path.join(outDir, `step-replay-${mode}.md`)}`);
	}
	console.log(report);
	if (result.workspace && !process.argv.includes("--keep-workspace")) rmSync(result.workspace, { recursive: true, force: true });
}

if (process.argv[1]?.endsWith("stepReplay.mjs")) void main();
