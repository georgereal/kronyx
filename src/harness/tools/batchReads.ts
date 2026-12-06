/**
 * read_files on the harness path (vscode-free). One call reads several files —
 * for models that emit a single tool call per turn, this turns N serial read
 * round-trips into one. Fans out to the wrapped port's read_file, so permission
 * checks and hidden-mode filtering apply per file. Output is capped per file
 * and in total; anything elided is recoverable through the session log.
 */

import type { ToolPort, ToolResult, ToolSpec } from "../core/contracts";

export const READ_FILES = "read_files";
const MAX_FILES = 8;
const CONCURRENCY = 4;
const PER_FILE_CAP = 6000;
const TOTAL_CAP = 30000;

const SPEC: ToolSpec = {
	name: READ_FILES,
	description:
		"Read several files in one call. Preferred over repeated read_file calls: pass an array of {path, start_line?, end_line?} (max 8). Each section is capped; use read_file for a single file or a large range.",
	inputSchema: {
		type: "object",
		properties: {
			files: {
				type: "array",
				maxItems: MAX_FILES,
				items: {
					type: "object",
					properties: {
						path: { type: "string", description: "Path relative to the workspace root." },
						start_line: { type: "integer", minimum: 1 },
						end_line: { type: "integer", minimum: 1 },
					},
					required: ["path"],
				},
			},
		},
		required: ["files"],
	},
	parallel: true,
};

const cap = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n...[truncated]` : text);

/** Truncating a read result must not leave a `(lines 1-N of N)` header on
 *  partial content — the Working-files projection pinned exactly that lie as
 *  a "full copy" (Run A seq 290: a 138-line fragment pinned as a 304-line
 *  file). When the cut lands inside a numbered block, the header is rewritten
 *  to the lines actually present and names the continuation call. */
const capReadSection = (text: string, max: number): string => {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	let head = 0;
	let fixed = cut;
	for (;;) {
		const m = /\(lines (\d+)-(\d+) of (\d+)\)/.exec(cut.slice(head));
		if (!m) break;
		const idx = head + m.index;
		head = idx + m[0].length;
		const a = Number(m[1]), n = Number(m[3]);
		let last = a - 1;
		for (const line of cut.slice(head).split("\n")) {
			const nm = /^\s*(\d+)\| ?/.exec(line);
			if (!nm) break;
			last = Number(nm[1]);
		}
		if (last > a - 1 && last < n)
			fixed = fixed.replace(`lines ${a}-${m[2]} of ${n}`, `lines ${a}-${last} of ${n}, truncated — read_file the rest with start_line=${last + 1}`);
		break; // only the last (cut) section can be dishonest; earlier ones ended before the cut
	}
	return `${fixed}\n...[truncated]`;
};

interface FileRequest {
	path: string;
	start_line?: number;
	end_line?: number;
}

export function withBatchReads(base: ToolPort): ToolPort {
	const offersRead = () => base.specs().some((s) => s.name === "read_file");
	return {
		specs: () => {
			const offered = base.specs().filter((s) => s.name !== READ_FILES);
			return offersRead() ? [...offered, SPEC] : offered;
		},
		async execute(name, input, callId): Promise<ToolResult> {
			if (name !== READ_FILES) return base.execute(name, input, callId);
			if (!offersRead()) return { ok: false, output: "read_files is unavailable: read_file is not offered in this run." };
			const files = (input as { files?: unknown } | null)?.files;
			if (!Array.isArray(files) || files.length === 0) return { ok: false, output: "read_files needs a non-empty files array." };
			const requests: FileRequest[] = [];
			for (const f of files.slice(0, MAX_FILES)) {
				const r = f as FileRequest | null;
				if (r && typeof r.path === "string" && r.path) {
					requests.push({
						path: r.path,
						...(Number.isInteger(r.start_line) ? { start_line: r.start_line } : {}),
						...(Number.isInteger(r.end_line) ? { end_line: r.end_line } : {}),
					});
				}
			}
			if (!requests.length) return { ok: false, output: "read_files needs entries with a path string." };
			const results: ToolResult[] = new Array(requests.length);
			let next = 0;
			await Promise.all(
				Array.from({ length: Math.min(CONCURRENCY, requests.length) }, async () => {
					while (next < requests.length) {
						const i = next++;
						const req = requests[i]!;
						try {
							results[i] = await base.execute("read_file", req, callId);
						} catch (err) {
							results[i] = { ok: false, output: `tool error: ${err instanceof Error ? err.message : String(err)}` };
						}
					}
				}),
			);
			const sections = requests.map((req, i) => {
				const r = results[i]!;
				const body = r.ok ? capReadSection(r.output, PER_FILE_CAP) : cap(r.output, PER_FILE_CAP);
				return `### ${req.path}${r.ok ? "" : " (failed)"}\n${body}`;
			});
			const joined = sections.join("\n\n");
			const ok = results.every((r) => r.ok);
			return { ok, output: capReadSection(joined, TOTAL_CAP) };
		},
	};
}
