/**
 * Rule-file permissions (Claude Code-style): layered allow/ask/deny lists of
 * `tool` or `tool(glob)` rules. vscode-free — shared by the extension and the
 * cloud worker.
 *
 * Layers (most-local-first):
 *   ~/.kronyx/permissions.json              global — the only cross-repo layer
 *   <repo>/.kronyx/permissions.json         committed, repo-scoped
 *   <repo>/.kronyx/permissions.local.json   personal, repo-scoped, gitignored
 *
 * Precedence: the global deny list is an unoverridable floor (a repo cannot
 * `allow` what the user denied globally); otherwise the most-local matching
 * rule wins, so a local allow CAN override a committed repo deny.
 */

export type PermissionAction = "allow" | "ask" | "deny";
export type PermissionDecision = PermissionAction | undefined;

export interface PermissionRules {
	allow: string[];
	ask: string[];
	deny: string[];
}

export interface PermissionLayers {
	global: PermissionRules;
	project: PermissionRules;
	local: PermissionRules;
	/** Optional per-mode global overrides keyed by "ask" | "plan" | "agent". */
	modes?: Record<string, PermissionRules>;
}

const EMPTY: PermissionRules = { allow: [], ask: [], deny: [] };

const asList = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((r): r is string => typeof r === "string" && r.trim().length > 0) : [];

/** Parse a permissions document; tolerates missing/extra keys. */
export function parsePermissions(json: unknown): PermissionRules {
	const p = (json as { permissions?: Record<string, unknown> } | null)?.permissions ?? json;
	if (!p || typeof p !== "object") return { ...EMPTY };
	return {
		allow: asList((p as Record<string, unknown>).allow),
		ask: asList((p as Record<string, unknown>).ask),
		deny: asList((p as Record<string, unknown>).deny),
	};
}

export function parsePermissionsText(text: string): PermissionRules {
	try {
		return parsePermissions(JSON.parse(text));
	} catch {
		return { ...EMPTY };
	}
}

/** Parse the optional `permissions.modes` map — per-mode global overrides. */
export function parseModePermissions(json: unknown): Record<string, PermissionRules> {
	if (typeof json === "string") {
		try {
			return parseModePermissions(JSON.parse(json));
		} catch {
			return {};
		}
	}
	const p = (json as { permissions?: Record<string, unknown> } | null)?.permissions ?? json;
	const modes = (p as Record<string, unknown> | null)?.modes;
	if (!modes || typeof modes !== "object") return {};
	const out: Record<string, PermissionRules> = {};
	for (const [mode, rules] of Object.entries(modes as Record<string, unknown>)) {
		const parsed = parsePermissions(rules);
		if (parsed.allow.length || parsed.ask.length || parsed.deny.length) out[mode] = parsed;
	}
	return out;
}

/** Map any runtime mode onto the rule-bucket keys the web UI exposes. */
export function modeKey(mode: string | undefined): string {
	return mode === "ask" || mode === "plan" ? mode : "agent";
}

/** The value a `tool(glob)` rule matches against per tool. */
export function ruleTarget(toolName: string, input: unknown): string {
	const rec = (input ?? {}) as Record<string, unknown>;
	const str = (k: string) => (typeof rec[k] === "string" ? rec[k] : undefined);
	switch (toolName) {
		case "run_command":
		case "start_process":
			return str("command") ?? "";
		case "browser_use":
			return str("url") ?? str("task") ?? "";
		case "switch_environment":
			return str("template") ?? str("templateName") ?? "";
		default:
			return str("path") ?? str("file") ?? str("rel") ?? str("pattern") ?? "";
	}
}

/** Path-targeted tools: `*` stays within a path segment. Everything else
 *  (commands, URLs, templates) treats `*` as any run of characters. */
const PATH_TOOLS = new Set([
	"read_file",
	"write_file",
	"edit_file",
	"append_file",
	"insert_lines", "replace_lines", "undo_edit",
	"file_editor",
	"list_files",
	"search_files",
	"save_plan",
]);

/** `*` (segment-limited for paths, anything for commands) and `**` (anything). */
export function globToRe(glob: string, isPath: boolean): RegExp {
	const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	const re = esc
		.replace(/\*\*\//g, "\uE001")
		.replace(/\*\*/g, "\uE000")
		.replace(/\?/g, ".")
		.replace(/\*/g, isPath ? "[^/]*" : ".*")
		.replace(/\uE000/g, ".*")
		.replace(/\uE001/g, "(?:.*/)?");
	return new RegExp(`^${re}$`);
}

/** One rule: "tool" or "tool(glob)". The tool part accepts `*`/`?` globs
 *  (e.g. `mcp_*` to gate every MCP tool). */
function ruleMatches(rule: string, toolName: string, target: string): boolean {
	const m = /^([\w*?-]+)(?:\((.*)\))?$/.exec(rule.trim());
	if (!m) return false;
	const nameHit = m[1].includes("*") || m[1].includes("?") ? globToRe(m[1], false).test(toolName) : m[1] === toolName;
	if (!nameHit) return false;
	if (m[2] === undefined) return true; // whole-tool rule
	return globToRe(m[2], PATH_TOOLS.has(toolName)).test(target);
}

const matchList = (rules: string[], toolName: string, target: string): boolean =>
	rules.some((r) => ruleMatches(r, toolName, target));

const matchLayer = (rules: PermissionRules, toolName: string, target: string): PermissionDecision => {
	if (matchList(rules.deny, toolName, target)) return "deny";
	if (matchList(rules.allow, toolName, target)) return "allow";
	if (matchList(rules.ask, toolName, target)) return "ask";
	return undefined;
};

/**
 * Evaluate a tool call against the layered rules. Global deny wins outright;
 * then local, then project, then global allow/ask. Returns undefined when no
 * rule matches (caller falls back to mode defaults).
 */
export function evaluate(layers: PermissionLayers, toolName: string, input: unknown, mode?: string): PermissionDecision {
	// A shell command is as permitted as its least permitted part: `npm run test:unit && rm -rf /tmp/x` is denied by a
	// deny on `rm -rf *`, and an allow on `npm run test:*` does not allow what follows the `&&`.
	if (toolName === "run_command" || toolName === "start_process") {
		const whole = ruleTarget(toolName, input);
		const parts = commandParts(whole);
		if (parts.length > 1) {
			const decisions = [whole, ...parts].map((cmd) => evaluateOne(layers, toolName, { ...((input ?? {}) as object), command: cmd }, mode));
			if (decisions.includes("deny")) return "deny";
			if (decisions.includes("ask")) return "ask";
			return decisions.slice(1).every((d) => d === "allow") ? "allow" : undefined;
		}
	}
	return evaluateOne(layers, toolName, input, mode);
}

/**
 * The simple commands a shell command line runs: split at `&&`, `||`, `;`, `|`, `&` and newlines outside quotes, plus
 * the commands inside `$(…)`, backticks and `sh -c "…"` / `bash -c '…'`. Each part is trimmed; empty parts are dropped.
 */
export function commandParts(command: string): string[] {
	const out: string[] = [];
	const push = (part: string) => {
		const t = part.trim();
		if (!t) return;
		out.push(t);
		// The script a shell is told to run is a command line of its own.
		const inner = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*-c\s+(["'])([\s\S]*)\1\s*$/.exec(t);
		if (inner) for (const p of commandParts(inner[2]!)) out.push(p);
	};
	let cur = "";
	let quote: string | undefined;
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		if (quote) {
			cur += c;
			if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
			else if (c === quote) quote = undefined;
			// Command substitution runs even inside double quotes.
			if (quote === '"' && c === "$" && command[i + 1] === "(") {
				const end = closingParen(command, i + 1);
				for (const p of commandParts(command.slice(i + 2, end))) out.push(p);
			} else if (quote === '"' && c === "`") {
				const end = command.indexOf("`", i + 1);
				const stop = end < 0 ? command.length : end;
				for (const p of commandParts(command.slice(i + 1, stop))) out.push(p);
				cur += command.slice(i + 1, stop + 1);
				i = stop;
			}
			continue;
		}
		if (c === "'" || c === '"') { quote = c; cur += c; continue; }
		if (c === "\\" && i + 1 < command.length) { cur += c + command[++i]; continue; }
		if (c === "$" && command[i + 1] === "(") {
			const end = closingParen(command, i + 1);
			for (const p of commandParts(command.slice(i + 2, end))) out.push(p);
			cur += command.slice(i, end + 1);
			i = end;
			continue;
		}
		if (c === "`") {
			const end = command.indexOf("`", i + 1);
			const stop = end < 0 ? command.length : end;
			for (const p of commandParts(command.slice(i + 1, stop))) out.push(p);
			cur += command.slice(i, stop + 1);
			i = stop;
			continue;
		}
		if (c === "\n" || c === ";" || c === "|" || c === "&") {
			// `2>&1` and `>&2` are redirections, not separators.
			if (c === "&" && (command[i - 1] === ">" || command[i + 1] === ">")) { cur += c; continue; }
			push(cur);
			cur = "";
			if ((c === "&" || c === "|") && command[i + 1] === c) i++;
			continue;
		}
		cur += c;
	}
	push(cur);
	return out;
}

/** Index of the `)` closing the `(` at `open`, counting nesting; the end of the string when it never closes. */
function closingParen(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "(") depth++;
		else if (text[i] === ")" && --depth === 0) return i;
	}
	return text.length;
}

function evaluateOne(layers: PermissionLayers, toolName: string, input: unknown, mode?: string): PermissionDecision {
	let target = ruleTarget(toolName, input);
	let ruleName = toolName;
	// MCP tools are named `mcp_<server>_<tool>` — rules match the server as the
	// tool (`mcp_github`, `mcp_*`) and the subtool as the target glob, so
	// `mcp_github(create_*)` means "any create_* tool on the github server".
	if (toolName.startsWith("mcp_")) {
		const rest = toolName.slice(4);
		const sep = rest.indexOf("_");
		if (sep > 0) {
			ruleName = `mcp_${rest.slice(0, sep)}`;
			target = rest.slice(sep + 1);
		}
	}
	if (matchList(layers.global.deny, ruleName, target)) return "deny";
	for (const rules of [layers.local, layers.project]) {
		const d = matchLayer(rules, ruleName, target);
		if (d !== undefined) return d;
	}
	const modeRules = mode ? layers.modes?.[modeKey(mode)] : undefined;
	if (modeRules) {
		const d = matchLayer(modeRules, ruleName, target);
		if (d !== undefined) return d;
	}
	if (matchList(layers.global.allow, ruleName, target)) return "allow";
	if (matchList(layers.global.ask, ruleName, target)) return "ask";
	return undefined;
}

/** The narrowest useful rule for a "always allow this" card action. */
export function ruleFor(toolName: string, input: unknown): string {
	if (toolName.startsWith("mcp_")) {
		const rest = toolName.slice(4);
		const sep = rest.indexOf("_");
		if (sep > 0) return `mcp_${rest.slice(0, sep)}(${rest.slice(sep + 1)})`;
	}
	const target = ruleTarget(toolName, input);
	return target ? `${toolName}(${target})` : toolName;
}
