/** Where a Java process stands that does not end: jstack, from the JDK that runs it (vscode-free). */
import { execFile } from "node:child_process";
import type { StandFrame, Standing } from "../types";

export const javaStandsAt = (pid: number, command: string): Promise<Standing | undefined> => new Promise((done) => {
	const java = /^(\S*\/)?java\s/.exec(command);
	// The build tool waits for the test process it started, or runs the tests itself.
	if (!java) return done(undefined);
	execFile(`${java[1] ?? ""}jstack`, [String(pid)], { timeout: 6_000, maxBuffer: 8_000_000 }, (error, out) => {
		if (error) return done(undefined);
		const threads = String(out).split(/\n(?=")/).filter((t) => t.startsWith('"')).map((t) => ({ main: /^"(?:main|Test worker)"/.test(t), frames: [...t.matchAll(/^\s+at (?:[^\s(]*\/)?([\w$.<>]+)\.([\w$<>]+)\((\w+\.java):(\d+)\)/gm)].filter((m) => !/^(?:java|jdk|sun|javax|org\.(?:junit|apache|gradle|codehaus)|worker)\./.test(m[1]!)).map((m): StandFrame => ({ path: m[3]!, line: Number(m[4]), name: m[2]! })) }));
		done({ frames: (threads.filter((t) => t.frames.length).sort((a, b) => Number(b.main) - Number(a.main))[0]?.frames) ?? [] });
	});
});
