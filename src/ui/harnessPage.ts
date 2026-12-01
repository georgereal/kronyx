import * as vscode from "vscode";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { FileEventLog } from "../harness/core/eventLog";
import { buildHarnessReport, type HarnessReport } from "../harness/report/report";
import { analyze } from "../harness/report/runAnalysis";
import { sharedGates, type Gate } from "../harness/report/gates";
import { openStore, upsertHarnessReport } from "../store";

let panel: vscode.WebviewPanel | undefined;

type HarnessMessage =
	| { type: "list" }
	| { type: "report"; session: string; runId?: string }
	| { type: "upload"; session: string; runId: string }
	| { type: "export"; session: string; runId?: string }
	| { type: "rawEvents"; session: string; runId?: string }
	| { type: "analytics" };

/**
 * Live harness report: tails the session JSONL logs under .kronyx/harness/
 * and renders what the harness is planning, intervening on, spending, and
 * executing — while the run is still going. Works for every run in the log.
 */
export function openHarnessPage(context: vscode.ExtensionContext): void {
	if (panel) {
		panel.reveal();
		return;
	}
	panel = vscode.window.createWebviewPanel("kronyx.harnessReport", "Kronyx Harness Report", vscode.ViewColumn.Active, {
		enableScripts: true,
	});
	panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "kronyx.svg");
	const media = vscode.Uri.joinPath(context.extensionUri, "media");
	panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
	const js = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "harness.js"));
	const css = panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "harness.css"));
	panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Kronyx Harness Report</title>
</head>
<body>
<header>
  <div class="title-row">
    <h1>Harness report <span id="live" class="live-badge" hidden>● live</span> <span class="build-tag" title="redesign build — drawer, correlation graph, auto-loading Run Data">r2</span></h1>
    <div class="filters">
      <select id="session"><option value="">Select a session…</option></select>
      <select id="run"><option value="">All runs</option></select>
      <button id="refresh" title="Reload">⟳</button>
      <button id="upload" title="Queue this run's report for the dashboard (uploads on the next sync flush)">Queue ↗</button>
      <button id="export" title="Export the raw event log (JSONL) for this session">JSONL ⬇</button>
    </div>
  </div>
  <div class="prompt-bar" id="promptbar" hidden></div>
  <div class="hint" id="hint">Pick a session to see what the harness did.</div>
</header>
<main id="report"></main>
<script src="${js}"></script>
</body>
</html>`;
	panel.onDidDispose(() => {
		panel = undefined;
	});
	panel.webview.onDidReceiveMessage((m: HarnessMessage) => void handle(m));
	void panel.webview.postMessage({ type: "list" });
}

function harnessDir(): string | undefined {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	return root ? path.join(root, ".kronyx", "harness") : undefined;
}

/** Open logs keyed by file path — sync() tails only new lines on each poll. */
const openLogs = new Map<string, FileEventLog>();

async function logFor(file: string): Promise<FileEventLog> {
	let log = openLogs.get(file);
	if (!log) {
		log = await FileEventLog.open(file);
		openLogs.set(file, log);
	}
	return log;
}

async function listSessions(): Promise<{ name: string; file: string; at: number }[]> {
	const dir = harnessDir();
	if (!dir) return [];
	const entries = await fs.readdir(dir).catch(() => [] as string[]);
	const out: { name: string; file: string; at: number }[] = [];
	for (const file of entries.filter((f) => f.endsWith(".jsonl"))) {
		const stat = await fs.stat(path.join(dir, file)).catch(() => undefined);
		out.push({ name: file.slice(0, -".jsonl".length), file, at: stat?.mtimeMs ?? 0 });
	}
	return out.sort((a, b) => b.at - a.at);
}

async function readReport(session: string, runId?: string): Promise<{ report?: HarnessReport; events?: number; gates?: Gate[]; error?: string }> {
	const dir = harnessDir();
	if (!dir) return { error: "No workspace folder open." };
	const file = path.join(dir, `${session.replace(/[^\w-]+/g, "-")}.jsonl`);
	try {
		const log = await logFor(file);
		await log.sync();
		const events = await log.read();
		// The eval's measurement instrument applied to this run — the same
		// analysis + universal criteria, so production runs are read against
		// the exact standard the eval verifies.
		let gates: Gate[] | undefined;
		try {
			const scoped = runId ? events.filter((e) => (e as { runId?: string }).runId === runId) : events;
			const basis = scoped.length ? scoped : events;
			const lastStatus = [...basis].reverse().find((e) => e.type === "run.status") as { status?: string; reason?: string } | undefined;
			const at0 = basis[0]?.at ?? 0;
			const at1 = basis.at(-1)?.at ?? 0;
			gates = sharedGates(analyze({ outcome: { status: lastStatus?.status ?? "unknown", reason: lastStatus?.reason }, events: basis, wallMs: Math.max(0, at1 - at0) }));
		} catch {
			/* checks are additive observability — never break the report over them */
		}
		return { report: buildHarnessReport(events, { runId }), events: events.length, gates };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

async function handle(message: HarnessMessage): Promise<void> {
	if (!panel) return;
	switch (message.type) {
		case "list": {
			const sessions = await listSessions();
			void panel.webview.postMessage({ type: "sessions", sessions });
			break;
		}
		case "report": {
			const { report, events, gates, error } = await readReport(message.session, message.runId);
			void panel.webview.postMessage(error ? { type: "error", text: error } : { type: "report", report, runId: message.runId ?? "", events, gates });
			break;
		}
		case "upload": {
			const dir = harnessDir();
			const file = dir ? path.join(dir, `${message.session.replace(/[^\w-]+/g, "-")}.jsonl`) : "";
			try {
				const log = await logFor(file);
				await log.sync();
				// Uploads land as one mongo doc (16MB ceiling, shared with the raw events payload) — cap the wire-input captures tighter than the local view.
				const report = buildHarnessReport(await log.read(), { runId: message.runId, inputsBytesCap: 3 * 1024 * 1024 });
				const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
				upsertHarnessReport(await openStore(root), { runId: message.runId, session: message.session, report }, root);
				void panel.webview.postMessage({ type: "queued", runId: message.runId });
			} catch (err) {
				void panel.webview.postMessage({ type: "error", text: `Queue failed: ${err instanceof Error ? err.message : String(err)}` });
			}
			break;
		}
		case "rawEvents": {
			const dir = harnessDir();
			const file = dir ? path.join(dir, `${message.session.replace(/[^\w-]+/g, "-")}.jsonl`) : "";
			try {
				const text = await fs.readFile(file, "utf8");
				const lines = text.trim().split("\n");
				// The Run Data tab is the run's own event array when scoped — same
				// projection rule as the report, over the canonical session file.
				const scoped = message.runId ? lines.filter((l) => {
					try { return (JSON.parse(l) as { runId?: string }).runId === message.runId; } catch { return false; }
				}) : lines;
				void panel.webview.postMessage({ type: "rawEvents", session: message.session, runId: message.runId ?? "", lines: scoped });
			} catch (err) {
				void panel.webview.postMessage({ type: "error", text: `Raw events failed: ${err instanceof Error ? err.message : String(err)}` });
			}
			break;
		}
		case "analytics": {
			try {
				const sessions = await listSessions();
				const { buildHarnessAnalytics } = await import("../harness/report/report");
				const reports = [];
				for (const s of sessions.slice(0, 30)) {
					const dir = harnessDir();
					const file = dir ? path.join(dir, `${s.name.replace(/[^\w-]+/g, "-")}.jsonl`) : "";
					try {
						const log = await logFor(file);
						await log.sync();
						reports.push({ report: buildHarnessReport(await log.read()), session: s.name });
					} catch { /* skip unreadable logs */ }
				}
				void panel.webview.postMessage({ type: "analytics", analytics: buildHarnessAnalytics(reports) });
			} catch (err) {
				void panel.webview.postMessage({ type: "error", text: `Analytics failed: ${err instanceof Error ? err.message : String(err)}` });
			}
			break;
		}
		case "export": {
			const dir = harnessDir();
			const file = dir ? path.join(dir, `${message.session.replace(/[^\w-]+/g, "-")}.jsonl`) : "";
			try {
				const runId = typeof message.runId === "string" && message.runId ? message.runId : undefined;
				const baseName = `${message.session.replace(/[^\w-]+/g, "-")}${runId ? `-${runId.slice(0, 8)}` : ""}.jsonl`;
				const target = await vscode.window.showSaveDialog({
					defaultUri: vscode.Uri.file(path.join(dir ?? "", baseName)),
					filters: { "JSONL event log": ["jsonl"] },
				});
				if (!target) break;
				if (runId) {
					// Scoped export: the run's own event array — the session file stays canonical.
					const lines = (await vscode.workspace.fs.readFile(vscode.Uri.file(file))).toString().split("\n").filter(Boolean);
					const scopedLines = lines.filter((l) => {
						try { return (JSON.parse(l) as { runId?: string }).runId === runId; } catch { return false; }
					});
					await vscode.workspace.fs.writeFile(target, Buffer.from(scopedLines.join("\n") + "\n", "utf8"));
				} else {
					await vscode.workspace.fs.copy(vscode.Uri.file(file), target, { overwrite: true });
				}
				void panel.webview.postMessage({ type: "exported", path: target.fsPath });
			} catch (err) {
				void panel.webview.postMessage({ type: "error", text: `Export failed: ${err instanceof Error ? err.message : String(err)}` });
			}
			break;
		}
	}
}
