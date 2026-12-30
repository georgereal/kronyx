import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { redactForModel } from "./redact";
import { IGNORED_DIRS, isSensitivePath, type IgnoreIndex } from "./workspace";
import { inSkippedDir } from "./buildDirs";

export type EditBase = { path: string; hash: string; content?: string; retry?: { start: number; end: number } } | { path: string; omitted: "sensitive" | "oversize" | "unavailable" };
export const editHash = (text: string) => createHash("sha256").update(text).digest("hex");

interface Capture {
	expectedHash?: string;
	suggest?: (start: number, end: number) => void;
	secrets?: () => Iterable<string>;
	record: (base: EditBase) => void;
}

// AgentTool has no per-execution observer port. Scope the tap to the actual tool
// invocation, including thrown refusals, without putting file data in tool output.
export const editCapture = new AsyncLocalStorage<Capture>();

export async function recordEditBase(file: string, text: string, ignore: () => Promise<IgnoreIndex>, resolvedPath?: () => Promise<string>): Promise<void> {
	const capture = editCapture.getStore();
	if (!capture) return;
	const omit = (omitted: "sensitive" | "oversize" | "unavailable") => capture.record({ path: file, omitted });
	try {
		if (resolvedPath && await resolvedPath() !== file) return omit("sensitive");
		if (text.length > 800_000) return omit("oversize");
		if (text.includes("\uFFFD")) return omit("unavailable");
		if (inSkippedDir(IGNORED_DIRS, file) || file.split("/").includes(".kronyx") || isSensitivePath(file, await ignore()) ||
			redactForModel(text, capture.secrets?.()) !== text || /\b(?:password|token|secret|api[_-]?key)\s*[:=]\s*["'][^"']{8,}/i.test(text)) return omit("sensitive");
		capture.record({ path: file, hash: editHash(text), content: text });
	} catch {
		omit("unavailable");
	}
}
