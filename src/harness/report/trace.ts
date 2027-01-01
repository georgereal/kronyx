/**
 * Per-turn trace: for every main model.request — what was on the wire
 * (sections, board, tools offered), what the model returned, and what the
 * harness did with it — plus a run summary. Pure over SessionEvents,
 * vscode-free; observability only — nothing here is model-facing.
 */
import { interventions, renderInterventions, type Interventions } from "./interventions";
import { summarizeWaste, type WasteSummary } from "./waitStreaks";
import type { SessionEvent } from "../core/contracts/events";
import { WRITE_ISH } from "../core/taskLedger";
import { SHELL_TOOL_NAMES } from "../tools/readOnly";
import { shellWriteTargets } from "../core/canonical";
import { isVerificationCommand, verificationExitCanBeMasked } from "../tools/verification";
import { isNoMatchExit } from "../../context/ingest/normalizeToolResult";
import { REPORT_MARK } from "../../languages/engine/results";

type ModelRequest = Extract<SessionEvent, { type: "model.request" }>;

interface WireMessage {
	kind?: string;
	text?: string;
	output?: string;
	name?: string;
	callId?: string;
	ok?: boolean;
	toolCalls?: unknown;
	seq?: number;
}

const MARKERS = {
	compressed: "[tool result compressed",
	elided: "[tool result elided",
	consumed: "[evidence consumed",
	planAdmin: "[plan admin",
} as const;

interface SectionStat {
	chars: number;
	count: number;
}

function stat(): SectionStat {
	return { chars: 0, count: 0 };
}

export interface TraceTurn {
	seq: number;
	turn: number;
	requestChars: number;
	inputTokens?: number;
	effectiveInputTokens?: number;
	sections: {
		system: SectionStat;
		board: SectionStat;
		recap: SectionStat;
		executionState: SectionStat;
		ideState: SectionStat;
		userInput: SectionStat;
		harnessNotes: SectionStat;
		assistantHistory: SectionStat;
		workingFiles: SectionStat;
		toolResults: Record<"full" | "compressed" | "elided" | "consumed" | "planAdmin" | "other", SectionStat>;
	};
	board: { tasks: { id: string; status: string }[]; staleLines: number; superseded: boolean; chars: number };
	boardDiff?: { added: string[]; removed: string[]; statusChanges: { id: string; from: string; to: string }[] };
	recap: { chars: number; hash: number };
	recapChanged?: boolean;
	workingFiles: { chars: number; files: string[] };
	tools: { offered: string[] | null; hidden: string[] | null; stripped: boolean | null; implementationStartLocked: boolean | null };
	toolsDiff?: { added: string[]; removed: string[] } | null;
	response?: {
		textChars: number;
		head: string;
		reasoningChars: number;
		calls: { name: string; summary: string; idIssue?: string }[];
		usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number };
		truncated: boolean;
	};
	outcomes: { name: string; status: string }[];
	notes: string[];
	loopVerdicts: { level: string; reason?: string }[];
	verifierResults: { command?: string; ok: boolean }[];
	transitions: string[];
	planReplaces: { planId?: string; created: number; staled: number }[];
	recaps: number;
	compactions: number;
	autoAnswers: number;
	harnessErrors: { site: string; message: string }[];
	runStatus?: { status: string; reason?: string };
}

export interface TraceSummary {
	model: string;
	autonomy?: { tier: string; source: string; buildId?: string; gitSha?: string; gitDirty?: boolean };
	status: string;
	reason?: string;
	turns: number;
	inputTokens: { total: number; mean: number; max: number };
	/** Provider-reported usage summed over every model.response (manifest counts are estimates). */
	providerUsage: { input: { total: number; main: number; aux: number }; output: number; cached: number };
	outputTokens: number;
	writesOk: number;
	filesWritten: Record<string, number>;
	verification: { modelRun: { pass: number; fail: number }; harnessVerifier: { pass: number; fail: number } };
	/** Shell calls that failed but were NOT verification commands — keeps the
	 *  verification pass/fail honest (ls/jar inspections used to inflate ✗). */
	shellCommandsFailed: number;
	contextWindow?: { tokens: number; source: string };
	turnsPerWrite: number | null;
	inputTokensPerWrite: number | null;
	/** Wasted turns: repeated call targets in no-write streaks, and verification passes repeated after green. */
	waste: WasteSummary;
	calls: { total: number; ok: number; refused: number; errored: number; notOffered: number; noMatch: number };
	refusalsByRule: Record<string, number>;
	errorsByTool: Record<string, number>;
	replaces: { count: number; perWrite: number | null };
	repeatedCalls: { count: number; top: { key: string; count: number }[] };
	/** Reads of a path with no successful write to it since the previous read —
	 *  the re-read loop metric: identical content fetched again for nothing. */
	unchangedReReads: { count: number; top: { path: string; count: number }[] };
	meanBoardShare: number;
	meanStaleLines: number;
	recaps: { count: number; meanChars: number; meanCovers: number; thrash: boolean; disabled?: boolean };
	/** implementation.symbol-facts notes + total language-server probe latency. */
	symbolFacts: { count: number; probeMs: number };
	/** symbol.probe outcomes — facts found / empty / errored, so a silent probe lane is visible. */
	symbolProbes: { facts: number; empty: number; error: number };
	turnsWithHiddenTools: number;
	textOnlyTurns: number;
	questionPauses: number;
	autoAnswers: number;
	networkRetries: number;
	/** Results of commands and checks that were read from the test runner's own report. */
	reportedTests: number;
	/** Files one reply was asked for, what set that, and the replies that did write several. */
	replies: { asked: number; source: string; several: number; most: number };
	budgetPauses: number;
	turnLimitPauses: number;
	/** What the harness did and whether it helped. */
	interventions: Interventions;
}

export interface Trace {
	runId: string;
	turns: TraceTurn[];
	summary: TraceSummary;
}

function hashText(s: string): number {
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	return h >>> 0;
}

function callSummary(name: string, input: unknown): string {
	if (input && typeof input === "object") {
		const o = input as Record<string, unknown>;
		const pick = typeof o.path === "string" ? o.path
			: typeof o.command === "string" ? o.command
			: typeof o.taskId === "string" ? o.taskId
			: typeof o.file_path === "string" ? o.file_path
			: JSON.stringify(o);
		return pick.slice(0, 120);
	}
	return String(input ?? "").slice(0, 120);
}

const BOARD_LINE = /^-\s+(\S+)\s*\[([^\]]+)\]/;

/** How many files the replies wrote at once, beside what they were asked for. */
function repliesOf(events: readonly SessionEvent[], reply: { files: number; source: string } | undefined): { asked: number; source: string; several: number; most: number } {
	const files = events.flatMap((e) => (e.type === "model.response" ? [new Set(e.toolCalls.filter((c) => WRITE_ISH.has(c.name)).map((c) => (c.input as { path?: unknown } | undefined)?.path).filter(Boolean)).size] : []));
	return { asked: reply?.files ?? 1, source: reply?.source ?? "default", several: files.filter((n) => n > 1).length, most: Math.max(0, ...files) };
}

export function buildTrace(events: SessionEvent[], opts: { runId?: string } = {}): Trace {
	const runId = opts.runId ?? [...events].reverse().find((e) => e.runId)?.runId;
	const scoped = runId ? events.filter((e) => e.runId === runId) : events.slice();

	const turns: TraceTurn[] = [];
	const controlEvent = scoped.find((e): e is Extract<SessionEvent, { type: "harness.control" }> => e.type === "harness.control");
	let current: TraceTurn | undefined;
	const inputByCall = new Map<string, unknown>();
	let model = "";
	let lastStatus: { status: string; reason?: string } | undefined;
	let userInputs = 0;
	let prevBoard: Map<string, string> | undefined;
	let prevRecapHash: number | undefined;
	let prevTools: string[] | null | undefined; // undefined = unseen yet, null = old log
	const finishedOk = new Map<string, { name: string; ok: boolean; output: string }>();
	const requestsInTurn = new Map<string, { name: string; input: unknown }>();
	let auxPending = false;
	const provider = { input: { total: 0, main: 0, aux: 0 }, output: 0, cached: 0 };

	const newTurn = (e: ModelRequest): TraceTurn => {
		const sections: TraceTurn["sections"] = {
			system: stat(), board: stat(), recap: stat(), executionState: stat(), ideState: stat(),
			userInput: stat(), harnessNotes: stat(), assistantHistory: stat(), workingFiles: stat(),
			toolResults: { full: stat(), compressed: stat(), elided: stat(), consumed: stat(), planAdmin: stat(), other: stat() },
		};
		if (e.system) {
			sections.system.chars += e.system.length;
			sections.system.count++;
		}
		let boardText = "";
		let recapText = "";
		const workingFiles: string[] = [];
		let requestChars = e.system?.length ?? 0;
		for (const raw of e.messages as WireMessage[]) {
			const kind = raw?.kind;
			const text = typeof raw?.text === "string" ? raw.text : typeof raw?.output === "string" ? raw.output : "";
			requestChars += JSON.stringify(raw ?? {}).length;
			if (kind === "system") {
				if (text.startsWith("Task board:")) { sections.board.chars += text.length; sections.board.count++; boardText = text; }
				else if (text.startsWith("Working files (")) {
					sections.workingFiles.chars += text.length; sections.workingFiles.count++;
					for (const f of text.matchAll(/^### (\S+) \(\d+ lines\)$/gm)) workingFiles.push(f[1]!);
				}
				else if (text.startsWith("Recap of earlier")) { sections.recap.chars += text.length; sections.recap.count++; recapText = text; }
				else if (text.startsWith("Execution state:")) { sections.executionState.chars += text.length; sections.executionState.count++; }
				else { sections.harnessNotes.chars += text.length; sections.harnessNotes.count++; }
			} else if (kind === "user") {
				if (text.startsWith("IDE state")) { sections.ideState.chars += text.length; sections.ideState.count++; }
				else { sections.userInput.chars += text.length; sections.userInput.count++; }
			} else if (kind === "assistant") {
				sections.assistantHistory.chars += text.length;
				sections.assistantHistory.count++;
			} else if (kind === "tool") {
				const bucket = text.startsWith(MARKERS.compressed) ? "compressed"
					: text.startsWith(MARKERS.elided) ? "elided"
					: text.startsWith(MARKERS.consumed) ? "consumed"
					: text.startsWith(MARKERS.planAdmin) ? "planAdmin"
					: text.startsWith("[") ? "other"
					: "full";
				sections.toolResults[bucket].chars += text.length;
				sections.toolResults[bucket].count++;
			}
		}
		const tasks: { id: string; status: string }[] = [];
		let staleLines = 0;
		let superseded = false;
		for (const line of boardText.split("\n")) {
			if (line.startsWith("Superseded:")) { superseded = true; continue; }
			const m = BOARD_LINE.exec(line);
			if (m) {
				tasks.push({ id: m[1]!, status: m[2]! });
				if (m[2] === "stale") staleLines++;
			}
		}
		const board = { tasks, staleLines, superseded, chars: boardText.length };
		const t: TraceTurn = {
			seq: e.seq,
			turn: e.turn,
			requestChars,
			sections,
			board,
			recap: { chars: recapText.length, hash: hashText(recapText) },
			workingFiles: { chars: sections.workingFiles.chars, files: workingFiles },
			tools: {
				offered: e.tools ?? null,
				hidden: e.hiddenTools ?? null,
				stripped: e.stripped ?? null,
				implementationStartLocked: e.implementationStartLocked ?? null,
			},
			outcomes: [],
			notes: [],
			loopVerdicts: [],
			verifierResults: [],
			transitions: [],
			planReplaces: [],
			recaps: 0,
			compactions: 0,
			autoAnswers: 0,
			harnessErrors: [],
		};
		const boardMap = new Map(tasks.map((x) => [x.id, x.status]));
		if (prevBoard) {
			const added = [...boardMap.keys()].filter((id) => !prevBoard!.has(id));
			const removed = [...prevBoard.keys()].filter((id) => !boardMap.has(id));
			const statusChanges = [...boardMap.entries()]
				.filter(([id, s]) => prevBoard!.has(id) && prevBoard!.get(id) !== s)
				.map(([id, s]) => ({ id, from: prevBoard!.get(id)!, to: s }));
			t.boardDiff = { added, removed, statusChanges };
		}
		prevBoard = boardMap;
		if (prevRecapHash !== undefined) t.recapChanged = t.recap.hash !== prevRecapHash;
		prevRecapHash = t.recap.hash;
		if (prevTools !== undefined && t.tools.offered !== null && prevTools !== null) {
			const a = new Set(prevTools), b = new Set(t.tools.offered);
			t.toolsDiff = { added: t.tools.offered.filter((x) => !a.has(x)), removed: prevTools.filter((x) => !b.has(x)) };
		}
		prevTools = t.tools.offered;
		requestsInTurn.clear();
		return t;
	};

	for (const e of scoped) {
		if (e.type === "model.request") {
			// Main requests never carry `system` — only auxiliary calls (planning,
			// recap) ship their own prompt on the event.
			const aux = e.system !== undefined;
			if (aux) auxPending = true;
			if (!aux) {
				// The strategy emits a measurement probe (compaction check) as a second
				// model.request at the same turn before the real call — keep the last.
				if (current && current.turn === e.turn && current.response === undefined) turns.pop();
				current = newTurn(e);
				turns.push(current);
			}
			continue;
		}
		if (e.type === "user.input") {
			userInputs++;
			if (current && userInputs > 1) current.autoAnswers++;
			continue;
		}
		if (e.type === "run.status") {
			lastStatus = { status: e.status, ...(e.reason ? { reason: e.reason } : {}) };
			if (current) current.runStatus = lastStatus;
			continue;
		}
		if (e.type === "model.response" && auxPending) {
			// An auxiliary call's response — recap/planning subprocess usage,
			// counted in provider totals but never a turn's own response.
			auxPending = false;
			if (e.usage) {
				provider.input.total += e.usage.inputTokens;
				provider.input.aux += e.usage.inputTokens;
				provider.output += e.usage.outputTokens;
				provider.cached += e.usage.cachedTokens ?? 0;
			}
			continue;
		}
		if (!current) continue;
		switch (e.type) {
			case "context.manifest": {
				const m = e.manifest;
				if (m.modelId) model = `${m.providerId}/${m.modelId}`;
				// The manifest immediately following a main request is that turn's accounting.
				if (current.inputTokens === undefined) {
					current.inputTokens = m.inputTokenCount;
					current.effectiveInputTokens = m.effectiveInputTokenCount;
				}
				break;
			}
			case "model.response": {
				if (e.usage) {
					provider.input.total += e.usage.inputTokens;
					provider.input.main += e.usage.inputTokens;
					provider.output += e.usage.outputTokens;
					provider.cached += e.usage.cachedTokens ?? 0;
				}
				current.response = {
					textChars: e.text.length,
					head: e.text.slice(0, 300),
					reasoningChars: e.reasoning?.length ?? 0,
					calls: e.toolCalls.map((c) => ({ name: c.name, summary: callSummary(c.name, c.input), ...(c.idObservation ? { idIssue: c.idObservation.kind } : {}) })),
					...(e.usage ? { usage: e.usage } : {}),
					truncated: false,
				};
				for (const c of e.toolCalls) requestsInTurn.set(c.callId, { name: c.name, input: c.input });
				break;
			}
			case "tool.requested":
				inputByCall.set(e.callId, { name: e.name, input: e.input });
				break;
			case "tool.finished": {
				finishedOk.set(e.callId, { name: e.name, ok: e.ok, output: e.output });
				const req = requestsInTurn.get(e.callId) ?? inputByCall.get(e.callId);
				const name = e.name;
				let status: string;
				if (e.ok) status = "ok";
				else if (e.output.startsWith("Refused by ")) {
					const rule = e.output.slice("Refused by ".length).split(":")[0]!;
					status = `refused(${rule})`;
				} else if (e.output.startsWith("Blocked")) status = "blocked(loop)";
				else if (current.tools.offered && req && !current.tools.offered.includes(name)) status = "not-offered";
				else if (name === "run_command" && isNoMatchExit(((req as { input?: unknown } | undefined)?.input as { command?: string } | undefined)?.command, e.output)) status = "no-match";
				else status = `error(${e.output.split("\n")[0]!.slice(0, 200)})`;
				if (current.tools.offered && req && !current.tools.offered.includes(name) && status === "ok") status = "not-offered";
				current.outcomes.push({ name, status });
				break;
			}
			case "steer.note":
				current.notes.push(e.rule);
				if (e.rule === "provider.output-truncated" && current.response) current.response.truncated = true;
				break;
			case "test.rechecked":
				current.notes.push(`test.rechecked: ${e.ok ? "passed" : "failed"} (${e.command})`);
				break;
			case "loop.verdict":
				current.loopVerdicts.push({ level: e.level, ...(e.reason ? { reason: e.reason } : {}) });
				break;
			case "verifier.result":
				current.verifierResults.push({ ...(e.command ? { command: e.command } : {}), ok: e.ok });
				break;
			case "task.created":
				if (e.task.planId) current.planReplaces.push({ planId: e.task.planId, created: 1, staled: 0 });
				current.transitions.push(`+${e.task.id}${e.task.planId ? ` (${e.task.planId})` : ""}`);
				break;
			case "task.updated":
				current.transitions.push(`${e.id} → ${e.to}`);
				if (e.to === "stale" && current.planReplaces.length) current.planReplaces[current.planReplaces.length - 1]!.staled++;
				break;
			case "step.updated":
				current.transitions.push(`${e.taskId}/${e.stepId} → ${e.to}`);
				break;
			case "context.recap":
				current.recaps++;
				break;
			case "context.compaction":
				current.compactions++;
				break;
			case "harness.error":
				current.harnessErrors.push({ site: e.site, message: e.message });
				break;
			default:
				break;
		}
	}
	// Fold sequential task.created bursts for one planId into a single planReplaces entry.
	for (const t of turns) {
		const merged: TraceTurn["planReplaces"] = [];
		for (const p of t.planReplaces) {
			const last = merged[merged.length - 1];
			if (last && last.planId === p.planId) last.created += p.created;
			else merged.push({ ...p });
		}
		t.planReplaces = merged;
	}
	// task_replace calls counted per ok finish; created count attributed to the turn they landed in.

	// ---- summary ----
	const finished = [...finishedOk.entries()].map(([callId, f]) => ({ callId, ...f }));
	// A write is a file-changing call: a write tool, or a shell command whose target paths the
	// canonical detector finds (sed -i, perl -pi, python open(..., 'w'), redirects, cp/mv, tee).
	const shellTargetsOf = (name: string, input: unknown): string[] => {
		if (!SHELL_TOOL_NAMES.has(name)) return [];
		const cmd = (input as Record<string, unknown> | undefined)?.command;
		return typeof cmd === "string" ? shellWriteTargets(cmd) : [];
	};
	const writes = finished.filter((f) => f.ok && (WRITE_ISH.has(f.name) || shellTargetsOf(f.name, (inputByCall.get(f.callId) as { input?: unknown } | undefined)?.input).length > 0));
	const filesWritten: Record<string, number> = {};
	for (const w of writes) {
		const input = inputByCall.get(w.callId) as { input?: unknown } | undefined;
		const shellPaths = shellTargetsOf(w.name, input?.input);
		if (shellPaths.length) {
			for (const p of shellPaths) filesWritten[p] = (filesWritten[p] ?? 0) + 1;
			continue;
		}
		const path = input && typeof input.input === "object" && input.input
			? String((input.input as Record<string, unknown>).path ?? (input.input as Record<string, unknown>).file_path ?? "?")
			: "?";
		filesWritten[path] = (filesWritten[path] ?? 0) + 1;
	}
	let modelRunPass = 0, modelRunFail = 0, verifierPass = 0, verifierFail = 0, shellFailed = 0;
	for (const [callId, f] of finishedOk.entries()) {
		const req = inputByCall.get(callId) as { name?: string; input?: unknown } | undefined;
		if (req && SHELL_TOOL_NAMES.has(f.name) && typeof req.input === "object" && req.input) {
			const cmd = String((req.input as Record<string, unknown>).command ?? "");
			// Only unmasked verification invocations count — a masked exit code
			// (cmd | tail, cmd && next) can't be trusted as the build verdict.
			if (isVerificationCommand(cmd) && !verificationExitCanBeMasked(cmd, f.output)) {
				if (f.ok) modelRunPass++;
				else modelRunFail++;
			} else if (!f.ok) shellFailed++;
		}
	}
	for (const t of turns) for (const v of t.verifierResults) {
		if (v.ok) verifierPass++;
		else verifierFail++;
	}

	const inputToks = turns.map((t) => t.inputTokens).filter((x): x is number => x !== undefined);
	const outputToks = turns.reduce((n, t) => n + (t.response?.usage?.outputTokens ?? 0), 0);
	let okCalls = 0, refused = 0, errored = 0, notOffered = 0, noMatch = 0;
	const refusalsByRule: Record<string, number> = {};
	const errorsByTool: Record<string, number> = {};
	for (const t of turns) for (const o of t.outcomes) {
		if (o.status === "ok") okCalls++;
		else if (o.status.startsWith("refused(")) {
			refused++;
			const rule = o.status.slice(8, -1);
			refusalsByRule[rule] = (refusalsByRule[rule] ?? 0) + 1;
		} else if (o.status === "blocked(loop)") refused++;
		else if (o.status === "not-offered") notOffered++;
		else if (o.status === "no-match") noMatch++;
		else if (o.status.startsWith("error(")) { errored++; errorsByTool[o.name] = (errorsByTool[o.name] ?? 0) + 1; }
	}
	// Every finished call lands in exactly one bucket, so the buckets always sum to the total.
	const totalCalls = turns.reduce((n, t) => n + t.outcomes.length, 0);
	let replaceCount = 0;
	const seen = new Map<string, number>();
	for (const [callId, f] of finishedOk.entries()) {
		const req = inputByCall.get(callId) as { name?: string; input?: unknown } | undefined;
		if (f.name === "task_replace" && f.ok) replaceCount++;
		if (req) {
			const key = `${f.name}:${JSON.stringify(req.input)}`;
			seen.set(key, (seen.get(key) ?? 0) + 1);
		}
	}
	const repeated = [...seen.entries()].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]);
	// Unchanged re-reads: a read of a path that was already read and never
	// successfully written since — pure re-fetch. Write markers update on the
	// finished event; reads are judged at request time against that state.
	const READ_CALL = /^(read_file|read_files|open_file)$/;
	const readCall = (name: string, input: unknown) =>
		READ_CALL.test(name) || (name === "file_editor" && ["view", "symbols"].includes(String((input as Record<string, unknown> | undefined)?.command ?? "")));
	const writeCall = (name: string, input: unknown) =>
		(WRITE_ISH.has(name) || (SHELL_TOOL_NAMES.has(name) && shellWriteTargets(String((input as Record<string, unknown> | undefined)?.command ?? "")).length > 0)) && !(name === "file_editor" && ["view", "symbols"].includes(String((input as Record<string, unknown> | undefined)?.command ?? "")));
	const callPaths = (input: unknown): string[] => {
		const o = input as Record<string, unknown> | undefined;
		if (!o || typeof o !== "object") return [];
		const out: string[] = [];
		for (const k of ["path", "file", "filePath", "target_file"]) if (typeof o[k] === "string") out.push(o[k] as string);
		if (Array.isArray(o.paths)) for (const p of o.paths) if (typeof p === "string") out.push(p);
		return out;
	};
	const readAt = new Map<string, number>();
	const writtenSinceRead = new Set<string>();
	let unchangedReReads = 0;
	const reReadTop = new Map<string, number>();
	for (const e of scoped) {
		if (e.type === "tool.requested" && readCall(e.name, e.input)) {
			for (const p of callPaths(e.input)) {
				if (readAt.has(p) && !writtenSinceRead.has(p)) {
					unchangedReReads++;
					reReadTop.set(p, (reReadTop.get(p) ?? 0) + 1);
				}
				readAt.set(p, e.seq);
				writtenSinceRead.delete(p);
			}
		} else if (e.type === "tool.finished" && e.ok) {
			const req = inputByCall.get(e.callId) as { name?: string; input?: unknown } | undefined;
			if (req && writeCall(e.name, req.input)) {
				const shellPaths = SHELL_TOOL_NAMES.has(e.name) ? shellWriteTargets(String((req.input as Record<string, unknown> | undefined)?.command ?? "")) : [];
				for (const p of shellPaths.length ? shellPaths : callPaths(req.input)) writtenSinceRead.add(p);
			}
		}
	}
	const reReadPaths = [...reReadTop.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([path, count]) => ({ path, count }));
	const boardShares = turns.filter((t) => t.requestChars > 0).map((t) => t.sections.board.chars / t.requestChars);
	const recapEvents = scoped.filter((e) => e.type === "context.recap");
	// covered-event span per recap: this recap's boundary minus the previous
	// one (covers is cumulative, so the first recap's span is its boundary).
	const recapCovers = recapEvents.map((e) => (e as Extract<SessionEvent, { type: "context.recap" }>).covers);
	const recapSpans = recapCovers.map((c, i) => c - (recapCovers[i - 1] ?? 0));
	const symbolFactEvents = scoped.filter((e) => e.type === "steer.note" && (e as Extract<SessionEvent, { type: "steer.note" }>).rule === "implementation.symbol-facts");
	const symbolProbeMs = symbolFactEvents.reduce((n, e) => n + ((e as Extract<SessionEvent, { type: "steer.note" }>).latencyMs ?? 0), 0);
	const manifests = scoped.filter((e) => e.type === "context.manifest");
	const lastManifest = manifests[manifests.length - 1] as Extract<SessionEvent, { type: "context.manifest" }> | undefined;
	const recapDisabled = manifests.some((e) => (e as Extract<SessionEvent, { type: "context.manifest" }>).manifest.recapEnabled === false);
	const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
	const totalInput = inputToks.reduce((a, b) => a + b, 0);
	const summary: TraceSummary = {
		model,
		...(controlEvent ? { autonomy: {
			tier: controlEvent.control.autonomy,
			source: controlEvent.control.autonomySource,
			...(controlEvent.control.provenance.buildId ? { buildId: controlEvent.control.provenance.buildId } : {}),
			...(controlEvent.control.provenance.gitSha ? { gitSha: controlEvent.control.provenance.gitSha } : {}),
			...(controlEvent.control.provenance.gitDirty !== undefined ? { gitDirty: controlEvent.control.provenance.gitDirty } : {}),
		} } : {}),
		status: lastStatus?.status ?? "unknown",
		...(lastStatus?.reason ? { reason: lastStatus.reason } : {}),
		turns: turns.length,
		inputTokens: { total: totalInput, mean: Math.round(mean(inputToks)), max: inputToks.length ? Math.max(...inputToks) : 0 },
		providerUsage: provider,
		outputTokens: outputToks,
		writesOk: writes.length,
		filesWritten,
		verification: { modelRun: { pass: modelRunPass, fail: modelRunFail }, harnessVerifier: { pass: verifierPass, fail: verifierFail } },
		shellCommandsFailed: shellFailed,
		...(lastManifest?.manifest.contextWindow ? { contextWindow: lastManifest.manifest.contextWindow } : {}),
		turnsPerWrite: writes.length ? +(turns.length / writes.length).toFixed(2) : null,
		inputTokensPerWrite: writes.length ? Math.round(totalInput / writes.length) : null,
		waste: summarizeWaste(scoped),
		calls: { total: totalCalls, ok: okCalls, refused, errored, notOffered, noMatch },
		refusalsByRule,
		errorsByTool,
		replaces: { count: replaceCount, perWrite: writes.length ? +(replaceCount / writes.length).toFixed(2) : null },
		repeatedCalls: { count: repeated.length, top: repeated.slice(0, 5).map(([key, count]) => ({ key: key.slice(0, 160), count })) },
		unchangedReReads: { count: unchangedReReads, top: reReadPaths },
		meanBoardShare: +mean(boardShares).toFixed(3),
		meanStaleLines: +mean(turns.map((t) => t.board.staleLines)).toFixed(2),
		recaps: { count: recapEvents.length,
			meanChars: Math.round(mean(recapEvents.map((e) => (e as Extract<SessionEvent, { type: "context.recap" }>).text.length))),
			meanCovers: Math.round(mean(recapSpans) * 10) / 10,
			thrash: recapSpans.filter((c) => c < 10).length >= 3,
			...(recapDisabled ? { disabled: true } : {}) },
		symbolFacts: { count: symbolFactEvents.length, probeMs: symbolProbeMs },
		symbolProbes: {
			facts: scoped.filter((e) => e.type === "symbol.probe" && e.outcome === "facts").length,
			empty: scoped.filter((e) => e.type === "symbol.probe" && e.outcome === "empty").length,
			error: scoped.filter((e) => e.type === "symbol.probe" && e.outcome === "error").length,
		},
		turnsWithHiddenTools: turns.filter((t) => (t.tools.hidden?.length ?? 0) > 0).length,
		textOnlyTurns: turns.filter((t) => t.response && t.response.calls.length === 0).length,
		questionPauses: scoped.filter((e) => e.type === "run.status" && e.status === "paused" && e.reason === "question").length,
		autoAnswers: turns.reduce((n, t) => n + t.autoAnswers, 0),
		replies: repliesOf(scoped, controlEvent?.control.reply),
		reportedTests: scoped.filter((e) => e.type !== "model.request" && e.type !== "model.response" && JSON.stringify(e).includes(REPORT_MARK)).length,
		networkRetries: scoped.filter((e) => e.type === "harness.error" && e.site === "model.network-retry").length,
		budgetPauses: scoped.filter((e) => e.type === "run.status" && e.status === "paused" && e.reason?.startsWith("budget")).length,
		turnLimitPauses: scoped.filter((e) => e.type === "run.status" && e.status === "paused" && /turn/i.test(e.reason ?? "")).length,
		interventions: interventions(scoped),
	};
	return { runId: runId ?? "", turns, summary };
}

function fmtK(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function renderTraceSummary(t: Trace): string {
	const s = t.summary;
	const out: string[] = [];
	out.push("| metric | value |", "|---|---|");
	out.push(`| model | ${s.model || "?"} |`);
	if (s.autonomy) out.push(`| autonomy | ${s.autonomy.tier} (source: ${s.autonomy.source})${s.autonomy.buildId ? `, build ${s.autonomy.buildId}` : ""}${s.autonomy.gitSha ? `, git ${s.autonomy.gitSha.slice(0, 12)}${s.autonomy.gitDirty ? "+dirty" : ""}` : ""} |`);
	out.push(`| status | ${s.status}${s.reason ? ` — ${s.reason}` : ""} |`);
	out.push(`| turns | ${s.turns} |`);
	out.push(`| input tokens (provider) | ${fmtK(s.providerUsage.input.total)} = main ${fmtK(s.providerUsage.input.main)} + aux ${fmtK(s.providerUsage.input.aux)}; manifest estimate ${fmtK(s.inputTokens.total)} (${fmtK(s.inputTokens.mean)} mean / ${fmtK(s.inputTokens.max)} max per request) |`);
	out.push(`| output tokens | ${fmtK(s.providerUsage.output)} provider${s.providerUsage.cached ? `, ${fmtK(s.providerUsage.cached)} cached input` : ""} |`);
	out.push(`| writes ok | ${s.writesOk} (${s.turnsPerWrite ?? "?"} turns/write, ${s.inputTokensPerWrite ? fmtK(s.inputTokensPerWrite) : "?"} tok/write) |`);
	const w = s.waste;
	out.push(`| wasted turns | ${w.repeatTurns} repeat turns in ${w.stuckStreaks} stuck streak(s), ${fmtK(w.repeatInputTokens)} input tok; ${w.greenReverifies} green re-verify (${fmtK(w.greenReverifyInputTokens)} tok) |`);
	const files = Object.entries(s.filesWritten).sort((a, b) => b[1] - a[1]);
	out.push(`| files written | ${files.length ? files.map(([p, n]) => `${p} ×${n}`).join(", ") : "—"} |`);
	out.push(`| verification | model-run ${s.verification.modelRun.pass}✓/${s.verification.modelRun.fail}✗, harness verifier ${s.verification.harnessVerifier.pass}✓/${s.verification.harnessVerifier.fail}✗ |`);
	out.push(`| calls | ${s.calls.total} total: ${s.calls.ok} ok / ${s.calls.refused} refused / ${s.calls.errored} errored / ${s.calls.noMatch} no-match searches / ${s.calls.notOffered} not offered |`);
	const refRules = Object.entries(s.refusalsByRule).sort((a, b) => b[1] - a[1]);
	out.push(`| refusals by rule | ${refRules.length ? refRules.map(([r, n]) => `${r} ×${n}`).join(", ") : "—"} |`);
	const errs = Object.entries(s.errorsByTool).sort((a, b) => b[1] - a[1]);
	out.push(`| errors by tool | ${errs.length ? errs.map(([r, n]) => `${r} ×${n}`).join(", ") : "—"} |`);
	out.push(`| task_replace | ${s.replaces.count} (${s.replaces.perWrite ?? "?"} per write) |`);
	out.push(`| repeated calls | ${s.repeatedCalls.count}${s.repeatedCalls.top.length ? ` — top: ${s.repeatedCalls.top.map((r) => `${r.key} ×${r.count}`).join("; ")}` : ""} |`);
	out.push(`| unchanged re-reads | ${s.unchangedReReads.count}${s.unchangedReReads.top.length ? ` — top: ${s.unchangedReReads.top.map((r) => `${r.path} ×${r.count}`).join("; ")}` : ""} |`);
	out.push(`| board share of request | ${(s.meanBoardShare * 100).toFixed(1)}% mean |`);
	out.push(`| stale board lines | ${s.meanStaleLines} mean |`);
	out.push(`| context window | ${s.contextWindow ? `${fmtK(s.contextWindow.tokens)} (source: ${s.contextWindow.source})` : "unknown"} |`);
	out.push(`| verification-shell failures | ${s.shellCommandsFailed} |`);
	out.push(`| recaps | ${s.recaps.disabled ? "disabled" : `${s.recaps.count}, ${fmtK(s.recaps.meanChars)} chars mean, ${s.recaps.meanCovers} events mean span${s.recaps.thrash ? ", THRASH" : ""}`} |`);
	out.push(`| symbol-facts | ${s.symbolFacts.count}${s.symbolFacts.probeMs ? `, ${s.symbolFacts.probeMs}ms probe` : ""} |`);
	out.push(`| symbol probes | facts ${s.symbolProbes.facts} / empty ${s.symbolProbes.empty} / error ${s.symbolProbes.error} |`);
	out.push(`| hidden-tool turns | ${s.turnsWithHiddenTools} |`);
	out.push(`| text-only turns | ${s.textOnlyTurns} |`);
	out.push(`| question pauses / auto-answers | ${s.questionPauses} / ${s.autoAnswers} |`);
	out.push(`| test results read from the runner's report | ${s.reportedTests} |`);
	out.push(`| files asked for in one reply | ${s.replies.asked} (${s.replies.source}); ${s.replies.several} replies wrote several, at most ${s.replies.most} |`);
	out.push(`| network retries | ${s.networkRetries} |`);
	out.push(...renderInterventions(s.interventions));
	out.push(`| budget / turn-limit pauses | ${s.budgetPauses} / ${s.turnLimitPauses} |`);
	return out.join("\n");
}

export function renderTraceMarkdown(t: Trace): string {
	const out: string[] = [];
	out.push(`# Trace — ${t.runId}`, "");
	out.push("## Summary", "");
	out.push(renderTraceSummary(t));
	out.push("");
	out.push("## Turns", "");
	out.push("| turn | in-tok est/prov | board | recap | toolResults | hidden | calls → outcomes | notes |", "|---|---|---|---|---|---|---|---|");
	for (const turn of t.turns) {
		const tr = turn.sections.toolResults;
		const trChars = Object.values(tr).reduce((n, x) => n + x.chars, 0);
		out.push(`| ${turn.turn} | ${turn.inputTokens ? fmtK(turn.inputTokens) : "?"}${turn.response?.usage ? `/${fmtK(turn.response.usage.inputTokens)}` : ""} | ${fmtK(turn.board.chars)} | ${fmtK(turn.recap.chars)} | ${fmtK(trChars)} | ${turn.tools.hidden?.length ?? "—"} | ${turn.outcomes.map((o) => `${o.name}:${o.status}`).join("<br>") || "—"} | ${turn.notes.join(", ") || "—"} |`);
	}
	out.push("");
	out.push("## Turn detail", "");
	for (const turn of t.turns) {
		out.push(`<details><summary>Turn ${turn.turn} (seq ${turn.seq})</summary>`, "");
		out.push(`- request ${fmtK(turn.requestChars)} chars${turn.inputTokens !== undefined ? `, ${fmtK(turn.inputTokens)} input tokens (${fmtK(turn.effectiveInputTokens ?? turn.inputTokens)} effective)` : ""}`);
		const sec = turn.sections;
		const parts: string[] = [];
		for (const [k, v] of Object.entries(sec)) {
			if (k === "toolResults") continue;
			const vs = v as SectionStat;
			if (vs.count) parts.push(`${k} ${fmtK(vs.chars)}${vs.count > 1 ? ` ×${vs.count}` : ""}`);
		}
		const tr = Object.entries(sec.toolResults).filter(([, v]) => v.count).map(([k, v]) => `${k} ${fmtK(v.chars)}${v.count > 1 ? ` ×${v.count}` : ""}`);
		if (tr.length) parts.push(`toolResults: ${tr.join(", ")}`);
		if (parts.length) out.push(`- sections: ${parts.join("; ")}`);
		out.push(`- board: ${turn.board.tasks.length} live task(s), ${turn.board.staleLines} stale line(s)${turn.board.superseded ? ", superseded note" : ""}, ${fmtK(turn.board.chars)} chars`);
		if (turn.workingFiles.files.length) out.push(`- workingFiles ${fmtK(turn.workingFiles.chars)} chars: ${turn.workingFiles.files.join(", ")}`);
		if (turn.boardDiff && (turn.boardDiff.added.length || turn.boardDiff.removed.length || turn.boardDiff.statusChanges.length)) {
			out.push(`- board diff: +${turn.boardDiff.added.join(",") || "—"} −${turn.boardDiff.removed.join(",") || "—"}${turn.boardDiff.statusChanges.length ? ` changed: ${turn.boardDiff.statusChanges.map((c) => `${c.id} ${c.from}→${c.to}`).join(", ")}` : ""}`);
		}
		if (turn.recapChanged) out.push(`- recap changed (${fmtK(turn.recap.chars)} chars)`);
		if (turn.tools.offered) out.push(`- tools: ${turn.tools.offered.length} offered${turn.tools.hidden?.length ? `, hidden: ${turn.tools.hidden.join(", ")}` : ""}${turn.tools.stripped ? ", stripped" : ""}${turn.tools.implementationStartLocked ? ", implementation-start locked" : ""}`);
		if (turn.toolsDiff && (turn.toolsDiff.added.length || turn.toolsDiff.removed.length)) out.push(`- tools diff: +${turn.toolsDiff.added.join(",") || "—"} −${turn.toolsDiff.removed.join(",") || "—"}`);
		if (turn.response) {
			out.push(`- response: ${fmtK(turn.response.textChars)} chars text${turn.response.reasoningChars ? `, ${fmtK(turn.response.reasoningChars)} reasoning` : ""}${turn.response.usage ? `, usage in ${fmtK(turn.response.usage.inputTokens)}/out ${fmtK(turn.response.usage.outputTokens)}${turn.response.usage.cachedTokens ? `/cached ${fmtK(turn.response.usage.cachedTokens)}` : ""}` : ""}${turn.response.truncated ? ", TRUNCATED" : ""}`);
			if (turn.response.head.trim()) out.push(`  > ${turn.response.head.replace(/\n/g, "\n  > ").slice(0, 400)}`);
			for (const c of turn.response.calls) if (c.idIssue) out.push(`- tool ID (${c.name}): ${c.idIssue}; assigned a local ID`);
		}
		for (const o of turn.outcomes) out.push(`- ${o.name} → ${o.status}`);
		for (const v of turn.loopVerdicts) out.push(`- loop verdict: ${v.level}${v.reason ? ` — ${v.reason}` : ""}`);
		for (const v of turn.verifierResults) out.push(`- verifier: ${v.command ?? "?"} → ${v.ok ? "pass" : "fail"}`);
		for (const tr2 of turn.transitions) out.push(`- ${tr2}`);
		for (const p of turn.planReplaces) out.push(`- plan ${p.planId ?? "?"}: ${p.created} created, ${p.staled} staled`);
		if (turn.recaps) out.push(`- recaps ×${turn.recaps}`);
		if (turn.compactions) out.push(`- compactions ×${turn.compactions}`);
		if (turn.autoAnswers) out.push(`- auto-answers ×${turn.autoAnswers}`);
		for (const h of turn.harnessErrors) out.push(`- harness.error ${h.site}: ${h.message}`);
		if (turn.runStatus) out.push(`- run.status: ${turn.runStatus.status}${turn.runStatus.reason ? ` — ${turn.runStatus.reason}` : ""}`);
		out.push("", "</details>", "");
	}
	return out.join("\n");
}
