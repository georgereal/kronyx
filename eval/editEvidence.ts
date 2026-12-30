import { readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import type { SessionEvent } from "../src/harness/core/contracts";
import { editHash, type EditBase } from "../src/tools/editCapture";
import { fileHash } from "../src/harness/tools/requirements";

export function replayPath(raw: string): string | undefined {
	const file = raw.replaceAll("\\", "/").replace(/^.*?\/kronyx-eval-ws-[^/]+\//, "").replace(/^\.\//, "");
	if (!file || path.win32.isAbsolute(file) || file.split("/").some((p) => !p || p === "." || p === "..")) return undefined;
	return file;
}

/** Numbered facts lose line endings. Use the original fixture only when all numbered
 * lines agree, including blank lines and indentation. Never substitute today's tree. */
function baseline(root: string | undefined, file: string, block: string): string | undefined {
	if (!root || replayPath(file) !== file) return undefined;
	try {
		const base = realpathSync(root);
		const abs = realpathSync(path.join(base, file));
		if (!abs.startsWith(base + path.sep)) return undefined;
		const text = readFileSync(abs, "utf8");
		const lines = text.split(/\r?\n/);
		if (lines.length > 1 && lines.at(-1) === "") lines.pop();
		const n = lines.length;
		const numbered = lines.map((line, i) => String(i + 1).padStart(String(n).length) + "| " + line);
		if (block === [file + " (lines 1-" + n + " of " + n + "):", ...numbered].join("\n")) return text;
	} catch { /* The original project may be unavailable. */ }
	return undefined;
}

export class EditEvidence {
	private versions = new Map<string, string>();
	private facts = new Map<string, string>();
	private observed = new Map<string, string>();
	private invalid = new Set<string>();

	event(e: SessionEvent): void {
		if (e.type === "run.facts") {
			this.facts = new Map(e.files?.map((f) => [f.path, f.block]));
			this.observed.clear();
			this.invalid.clear();
		}
		if (e.type === "tool.requested" && e.name === "write_file") {
			const content = (e.input as { content?: unknown } | null)?.content;
			if (typeof content === "string") this.versions.set(editHash(content), content);
		}
		if (e.type === "tool.finished" && e.editBase && "hash" in e.editBase) {
			const { content, hash } = e.editBase;
			if (content !== undefined && editHash(content) === hash) this.versions.set(hash, content);
		}
		if (e.type === "workspace.changed") for (const change of e.changes) {
			if (change.unsaved) continue;
			if (change.content !== undefined) this.versions.set(editHash(change.content), change.content);
			this.invalidate(change.path);
			if (change.kind !== "deleted" && change.content !== undefined && change.hash === fileHash(change.content)) {
				this.observed.set(change.path, change.content);
				this.invalid.delete(change.path);
			}
		}
	}

	invalidate(file: string): void {
		this.observed.delete(file);
		this.facts.delete(file);
		this.invalid.add(file);
	}

	/** A successful tool's complete echo can establish the text again. */
	echo(file: string): void {
		this.invalid.delete(file);
	}

	snapshot(file: string, base: EditBase): string | undefined {
		if (replayPath(base.path) !== file || "omitted" in base) return undefined;
		const text = base.content ?? this.versions.get(base.hash);
		return text !== undefined && editHash(text) === base.hash ? text : undefined;
	}

	clear(): void {
		for (const file of [...this.facts.keys(), ...this.observed.keys()]) this.invalidate(file);
	}

	before(file: string, fixture: () => string | undefined, held: () => string | undefined): { text: string; source: string } | undefined {
		if (this.invalid.has(file)) return undefined;
		const observed = this.observed.get(file);
		if (observed !== undefined) return { text: observed, source: "workspace observation" };
		const copy = held();
		if (copy !== undefined) return { text: copy, source: "working copy" };
		const block = this.facts.get(file);
		const text = block ? baseline(fixture(), file, block) : undefined;
		return text === undefined ? undefined : { text, source: "matched project facts" };
	}
}
