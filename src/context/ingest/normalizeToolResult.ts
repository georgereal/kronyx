import type { NormalizeToolResultInput } from "../contracts/ports";
import type { ToolResultEnvelope } from "../contracts/execution";
import { sha256Text } from "../sharedCanonical";
import { renderFailureDigest } from "./failureDigest";

const SUMMARY_LIMIT = 700;
const LARGE_OUTPUT_CHARS = 12_000;

const clip = (text: string, max = SUMMARY_LIMIT): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 80))}\n[… ${text.length - max + 80} chars truncated in summary]`);

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const countMatches = (text: string, re: RegExp): number => (text.match(re) ?? []).length;

function commandSummary(output: string): { summary: string; structured: Record<string, unknown> } {
	const exit = /(?:^|\n)exit\s+(-?\d+)(?:\s|$)/i.exec(output)?.[1];
	const command = /^\s*[$>]\s*(.+)$/m.exec(output)?.[1];
	const failedTests = countMatches(output, /(?:^|\n)\s*(?:✕|×|FAIL(?:ED)?|failed)\s+[\w.()[\]<>/-]+/gi);
	const passed = /(\d+)\s+(?:tests?\s+)?passed/i.exec(output)?.[1];
	const failed = /(\d+)\s+(?:tests?\s+)?failed/i.exec(output)?.[1];
	const skipped = /(\d+)\s+(?:tests?\s+)?skipped/i.exec(output)?.[1];
	const errorLines = output.split("\n").filter((line) => /\b(error|exception|failed|failure|traceback|assert)\b/i.test(line)).slice(0, 4);
	const tail = output.trimEnd().split("\n").slice(-4).join("\n");
	const status = exit !== undefined ? `exit ${exit}` : "completed";
	const testPart = passed || failed || skipped ? `; tests ${passed ?? "?"} passed/${failed ?? "?"} failed/${skipped ?? "?"} skipped` : "";
	const errorPart = errorLines.length ? `; errors: ${oneLine(errorLines.join(" | ")).slice(0, 240)}` : "";
	return {
		summary: clip(`run_command ${status}${testPart}${errorPart}${!errorLines.length && tail ? `; tail: ${oneLine(tail).slice(0, 240)}` : ""}`),
		structured: {
			...(command ? { command } : {}),
			...(exit !== undefined ? { exitCode: Number(exit) } : {}),
			...(passed ? { passed: Number(passed) } : {}),
			...(failed ? { failed: Number(failed) } : {}),
			...(skipped ? { skipped: Number(skipped) } : {}),
			failedTestLines: failedTests || undefined,
			errorLines: errorLines.length ? errorLines : undefined,
		},
	};
}

function filePathFromInput(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const o = input as Record<string, unknown>;
	for (const key of ["path", "file", "filePath", "rel", "target_file"]) if (typeof o[key] === "string") return o[key];
	return undefined;
}

/** Structural sketch of a source file: imports plus symbol signatures — the
 * replay-relevant answer to "what's in this file" when the content is too
 * large to carry. Capped hard; the sketch orients re-reads, it doesn't replace them. */
function structuralSketch(output: string, maxLines = 14): string | undefined {
	const significant = output
		.split("\n")
		.filter((l) => /^\s*(import |export |package |public |private |protected |class |interface |enum |function |const |type |abstract |data class |sealed |fun |def |struct |impl |fn |#include)/.test(l))
		.map((l) => l.trimEnd())
		.filter((l) => l.length > 3);
	if (significant.length < 3) return undefined;
	const sketch = significant.slice(0, maxLines).join("\n");
	return clip(`structure:\n${sketch}${significant.length > maxLines ? `\n[+${significant.length - maxLines} more declarations]` : ""}`, 500);
}

/** The first error cluster of a failing command — compiler frame, test failure
 * header — rather than raw head noise. This is what compile-test iteration
 * actually re-reads. */
function errorCluster(output: string, maxLines = 8): string | undefined {
	const lines = output.split("\n");
	const firstErr = lines.findIndex((l) => /error|Error|ERROR|FAIL|Exception|cannot find|undefined is not|TS\d{4}/.test(l));
	if (firstErr < 0) return undefined;
	return lines.slice(firstErr, firstErr + maxLines).join("\n").slice(0, 480);
}

function genericSummary(toolName: string, input: unknown, output: string, ok: boolean): { summary: string; structured?: Record<string, unknown> } {
	const path = filePathFromInput(input);
	const lines = output ? output.split("\n").length : 0;
		if (/^run_command$/.test(toolName)) {
		const base = commandSummary(output);
		if (!ok) {
			// The distilled diagnosis (test failure list / compiler errors) leads — never the
			// tool's own exit banner, which the first-error-line cluster used to quote.
			const digest = renderFailureDigest(output, 8);
			if (digest) return { summary: clip(`run_command failed:\n${digest}`, 1600), structured: base.structured };
			const cluster = errorCluster(output);
			if (cluster) return { summary: clip(`${base.summary}\nfirst errors:\n${cluster}`), structured: base.structured };
		}
		return { ...base };
	}
	if (/^(read_file|read_files|open_file)$/.test(toolName)) {
		// The content is the point of a read — a bare metadata answer is worthless
		// on replay. Large files answer with their structural sketch; small ones
		// stay metadata-only because their content rides uncompressed anyway.
		const sketch = output.length > 2000 ? structuralSketch(output) : undefined;
		return {
			summary: `${toolName} ${ok ? "read" : "failed to read"}${path ? ` ${path}` : ""}: ${output.length} chars, ${lines} lines.${sketch ? `\n${sketch}` : ""}`,
			structured: { path, chars: output.length, lines },
		};
	}
	if (/^(write_file|edit_file|append_file|insert_lines|replace_lines|undo_edit|file_editor)$/.test(toolName)) {
		return {
			summary: `${toolName} ${ok ? "completed" : "failed"}${path ? ` on ${path}` : ""}: ${oneLine(output).slice(0, 220) || "no detail"}`,
			structured: { path, chars: output.length },
		};
	}
	if (/^(search_files|grep|list_files|glob|find_files)$/.test(toolName)) {
		const matches = countMatches(output, /\n/) + (output.trim() ? 1 : 0);
		// Few matches: the results ARE the answer — inline them rather than
		// describing them, so the replay tier carries the actual findings.
		// Listings and short search results inline their lines (up to 2k chars), so a compressed pointer
		// still names the paths the model needs instead of only counting them.
		const inlined = output.trim() && output.length <= 2000 ? `\n${output.trim()}` : "";
		return {
			summary: `${toolName} ${ok ? "returned" : "failed"} about ${matches} result line${matches === 1 ? "" : "s"}.${inlined}`,
			structured: { resultLines: matches, chars: output.length },
		};
	}
	if (/^run_tests?/.test(toolName)) return { ...commandSummary(output) };
	return {
		summary: clip(`${toolName} ${ok ? "completed" : "failed"}: ${oneLine(output).slice(0, 300) || `${output.length} chars`}`),
		structured: { chars: output.length, lines },
	};
}

export function evidenceRefFor(toolExecutionId: string): string {
	return `execution://tool/${encodeURIComponent(toolExecutionId)}/full-output`;
}

/** Creates the stable ingestion envelope. Raw output remains in the ledger/artifact store; this is the compact model/context representation. */
/** Evidence polarity per tool family — the structured signal the negative-evidence
 *  escalation counts. "Negative" means the tool ran correctly and the answer is
 *  "nothing there": zero search hits, the harness's no-matches grep marker, empty
 *  listings. Errors are broken invocations, a different thing entirely. */
/** A shell call whose final command is grep/rg that exited 1 answered "no matches": the
 *  search ran correctly and found nothing. Exit 1 from any other command stays a failure. */
export function isNoMatchExit(command: string | undefined, output: string): boolean {
	if (!command || !/^(?:tool error: )?exit 1(?:\n|$)/.test(output)) return false;
	const last = command.split(/&&|\|\||;|\n/).pop()?.trim() ?? "";
	return /^(?:grep|egrep|fgrep|rg)\b/.test(last);
}

function outcomeFor(toolName: string, ok: boolean, output: string, command?: string): ToolResultEnvelope["outcome"] {
	if (toolName === "run_command" && isNoMatchExit(command, output)) return "negative";
	if (!ok) return "error";
	if (/^(write_file|edit_file|append_file|insert_lines|replace_lines|undo_edit|file_editor|save_plan|task_)/.test(toolName)) return "neutral";
	if (/^run_command$/.test(toolName)) {
		// The no-matches marker is harness-generated stable text (fileTools.ts),
		// not user prose — matching it is contract consumption, not sniffing.
		if (/^exit 1\n\(no matches/.test(output)) return "negative";
		return "positive";
	}
	if (/^(search_files|grep|list_files|glob|find_files|search_symbols)$/.test(toolName)) {
		const meaningful = output.split("\n").filter((l) => l.trim() && !l.startsWith("(")).length;
		return meaningful === 0 || /^(no matches|\(no results)/i.test(output.trim()) ? "negative" : "positive";
	}
	if (/^(read_file|read_files|open_file|log_slice|recall_context)$/.test(toolName)) return "positive";
	return "neutral";
}

export function normalizeToolResult(input: NormalizeToolResultInput): ToolResultEnvelope {
	const summary = genericSummary(input.toolName, input.input, input.output, input.ok);
	const truncated = input.output.length > LARGE_OUTPUT_CHARS || /truncated|elided|\[…/.test(input.output.slice(0, 2000));
	// recall_context/log_slice are critical on success too: they are explicit recovery
	// of content compression already elided once. Letting a recovered result compress
	// again recreates the amnesia it just cured — the model must recover it again,
	// and the recovery loop replaces the re-read loop it was meant to prevent.
	const critical = !input.ok || /^run_command$/.test(input.toolName) || /^run_tests?/.test(input.toolName) || /^(recall_context|log_slice)$/.test(input.toolName);
	return {
		schemaVersion: 1,
		toolExecutionId: input.toolExecutionId,
		toolName: input.toolName,
		status: input.interrupted ? "interrupted" : input.ok ? "completed" : "failed",
		summary: summary.summary,
		...(summary.structured ? { structuredResult: summary.structured } : {}),
		evidenceRef: evidenceRefFor(input.toolExecutionId),
		truncated,
		rawChars: input.output.length,
		rawSha256: sha256Text(input.output),
		retentionClass: critical ? "critical" : input.output.length > LARGE_OUTPUT_CHARS ? "compactable" : "active",
		outcome: outcomeFor(input.toolName, input.ok, input.output, typeof (input.input as { command?: unknown } | undefined)?.command === "string" ? (input.input as { command: string }).command : undefined),
		provenance: { source: "tool_execution", verification: input.ok ? "observed" : "unverified" },
	};
}
