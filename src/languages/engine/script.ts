/** Starts a language's own tool on a text and gives back what it prints; undefined when it is not there (vscode-free). */
import { spawn } from "node:child_process";

export const askTool = (command: string, args: readonly string[], input: string, timeout = 15_000): Promise<string | undefined> =>
	new Promise((done) => {
		const child = spawn(command, args, { timeout, stdio: ["pipe", "pipe", "ignore"] });
		let out = "";
		child.stdout.on("data", (d) => { out += d; });
		child.on("error", () => done(undefined));
		child.stdin.on("error", () => undefined);
		child.on("close", (code) => done(code === 0 ? out : undefined));
		child.stdin.end(input);
	});

/** The same for a parser that answers with one JSON result per text. */
export async function askParser(command: string, args: readonly string[], texts: readonly string[]): Promise<Array<{ count: number; line?: number; error?: string }> | undefined> {
	if (!texts.length) return [];
	const out = await askTool(command, args, JSON.stringify(texts));
	try {
		const rows = JSON.parse(out ?? "") as unknown;
		return Array.isArray(rows) && rows.length === texts.length ? rows : undefined;
	} catch { return undefined; }
}
