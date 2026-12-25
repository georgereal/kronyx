/**
 * Output a command discards itself (vscode-free). `cmd 2>/dev/null` sends the error text nowhere, so a failing
 * command can exit 1 with nothing for the harness to show. The harness can re-run the same command with that
 * discard removed to see the error, but only when the discard is the sole reason the output is hidden.
 */

const STDERR_DISCARD = /\s*2>\s*\/dev\/null\b/g;

export const SILENT_HINT_MARK = "[harness: stderr discarded]";

/** True when the command sends stderr to /dev/null. */
export function discardsStderr(command: string): boolean {
	return /2>\s*\/dev\/null\b/.test(command);
}

/**
 * The command with its stderr discard removed, or undefined when there is nothing to remove or when another
 * stream is also discarded (stdout to /dev/null is a deliberate choice, and re-running with it restored could
 * print noise the model did not ask for).
 */
export function withStderrRestored(command: string): string | undefined {
	if (!discardsStderr(command)) return undefined;
	if (/(^|[^2])>\s*\/dev\/null\b/.test(command)) return undefined;
	const restored = command.replace(STDERR_DISCARD, "");
	return restored === command ? undefined : restored;
}
