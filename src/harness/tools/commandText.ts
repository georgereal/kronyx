/** A long check command as a short, recognizable label: the last command of the line, its classpath argument dropped
 *  (nemotron adv-v10-plan-r7: every requirement line, board check and plan gap was cut inside
 *  `mvn -q compile dependency:build-classpath … && java -cp "…"`, so all seven checks read the same). */
export function shortCommand(command: string, max = 160): string {
	const last = command.split(/\s*&&\s*/).at(-1)!.replace(/\s-(?:cp|classpath)\s+("[^"]*"|'[^']*'|\S+)/g, "").replace(/\s+/g, " ").trim();
	return last.length > max ? `${last.slice(0, max - 1)}…` : last;
}

/** Commands that only cut or reshape what they are piped. */
const OUTPUT_FILTER = /^(?:head|tail|grep|egrep|fgrep|sed|awk|cut|wc|sort|uniq|tr|less|more|cat)\b/;

/**
 * A check command with its trailing output filters removed (`| tail -1`, `| head -1`, `| grep -i x`) and stderr kept
 * (`2>/dev/null` → `2>&1`). The harness judges a run check by whether the output contains each expected line, so the
 * whole output never hides a line the check wants, and the program's own exit code is no longer the filter's. nemotron
 * adv-v10-plan-r21: `… repos_weird.csv 2>&1 | tail -1` got the rows the harness worked out for that input, printed only
 * the summary line, and failed on a program that was right; the model spent T12–T15 looking for the bug.
 */
export function unfilteredCommand(command: string): string {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | undefined;
	let start = 0;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === "\\" && quote === '"') i++;
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "(") depth++;
		else if (ch === ")") depth = Math.max(0, depth - 1);
		else if (ch === "|" && depth === 0 && command[i + 1] !== "|" && command[i - 1] !== "|") {
			parts.push(command.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(command.slice(start));
	while (parts.length > 1 && OUTPUT_FILTER.test(parts[parts.length - 1]!.trim())) parts.pop();
	return parts.join("|").trim().replace(/\s2>\s*\/dev\/null\b/g, " 2>&1");
}
