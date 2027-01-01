/** What a build tool could not download (vscode-free): the tool itself, or something the project needs. Such a run built and
 *  tested nothing, so it says nothing about the code. The patterns are the `fetch` part of the rule files. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { pattern } from "./messages";
import type { Tool } from "./tools";

export interface Fetch {
	/** The output of a run that ended because a download failed for the network's sake. Group `what`: the address or name. */
	failed: readonly string[];
	/** The end of the output while a download is still going on. */
	running?: string;
	/** The file in which a project says which version of the tool it wants; group 1 of `has`. */
	version?: { file: string; has: string; /** Where versions are kept (`~`), what a folder there is called (group 1), and the file that is there once one is complete. */ kept: { dir: string; name: string; ready: string } };
}
export interface FetchFailure { tool: string; what: string }
export interface ToolVersion { tool: string; file: string; line: number; version: string; installed: string[] }

/** `output`: of the whole command. */
export function fetchFailureIn(tools: readonly Tool[], output: string): FetchFailure | undefined {
	for (const t of tools) for (const p of t.fetch?.failed ?? []) {
		const m = pattern(p).exec(output);
		if (m) return { tool: t.name, what: m.groups?.what ?? t.name };
	}
	return undefined;
}

export const fetchRunning = (tools: readonly Tool[], output: string): boolean => {
	const end = output.slice(-2000);
	return tools.some((t) => t.fetch?.running && pattern(t.fetch.running).test(end));
};

const list = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

export function versionsIn(tools: readonly Tool[], root: string): ToolVersion[] {
	return tools.flatMap((t) => {
		const v = t.fetch?.version;
		if (!v || !existsSync(path.join(root, v.file))) return [];
		let text: string;
		try { text = readFileSync(path.join(root, v.file), "utf8"); } catch { return []; }
		const m = pattern(v.has).exec(text);
		if (!m) return [];
		const dir = v.kept.dir.replace(/^~/, homedir());
		const installed = list(dir).flatMap((d) => {
			const name = pattern(v.kept.name).exec(d)?.[1];
			const done = (at: string) => list(at).some((f) => pattern(v.kept.ready).test(f));
			return name && list(path.join(dir, d)).some((h) => done(path.join(dir, d, h))) ? [name] : [];
		});
		return [{ tool: t.name, file: v.file, line: text.slice(0, m.index).split("\n").length, version: m[1]!, installed: [...new Set(installed)] }];
	});
}
