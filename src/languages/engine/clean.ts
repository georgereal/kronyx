/** A tool's output without the lines that say nothing about the project, by the patterns in its file: `noise` and `frames`
 *  (vscode-free). A line a program or a test printed is never touched. */
import { everywhere, pattern } from "./messages";
import type { Tool } from "./tools";

export function cleanBy(tools: readonly Tool[], command: string, output: string): string {
	const used = tools.some((t) => t.programs.some((p) => new RegExp(`(?:^|[\\s;&|(/])${p.replace(/[.+]/g, "\\$&")}(?=\\s|$)`).test(command)));
	if (!used) return output;
	const noise = tools.flatMap((t) => t.noise ?? []).map(pattern);
	let text = output.split("\n").filter((l) => !noise.some((n) => n.test(l))).join("\n");
	for (const t of tools) if (t.frames) text = `${text}\n`.replace(everywhere(t.frames), (m) => { const n = m.split("\n").filter((l) => /^\s*(?:File "|at )/.test(l)).length; return `  … ${n} library frame${n === 1 ? "" : "s"} left out\n`; }).slice(0, -1);
	return text.trim() ? text : output;
}
