/** Where a Node process stands that does not end (vscode-free). A signal opens its debugger, which also answers in a busy loop. */
import type { StandFrame, Standing } from "../types";

const PORT = 9229;
const list = async (): Promise<string | undefined> => {
	try { return ((await (await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(500) })).json()) as Array<{ webSocketDebuggerUrl: string }>)[0]?.webSocketDebuggerUrl; } catch { return undefined; }
};
const WAITS: Array<[RegExp, string]> = [
	[/TCPServerWrap|PipeServerWrap/, "a server that is still listening (it has to be closed, in a test as well: `server.close()`)"],
	[/TCP(?:Socket)?Wrap|TLSWrap/, "an open network connection"],
	[/Timeout/, "a timer (`setInterval`, or a long `setTimeout`) that was not cleared"],
	[/ProcessWrap/, "a process it started that does not end"],
	[/TTYWrap|PipeWrap/, "input that does not come"],
];

export async function nodeStandsAt(pid: number, command: string): Promise<Standing | undefined> {
	const Socket = (globalThis as { WebSocket?: new (url: string) => WebSocket }).WebSocket;
	// Another program's debugger on that port is not to be touched.
	if (!/^\S*\bnode(?:\.exe)?\s/.test(command) || /\/npm(?:-cli\.js)?\b|\s--test\b/.test(command) || !Socket || (await list())) return undefined;
	process.kill(pid, "SIGUSR1");
	let url: string | undefined;
	for (let i = 0; i < 15 && !url; i++) { await new Promise((r) => setTimeout(r, 100)); url = await list(); }
	if (!url) return undefined;
	const ws = new Socket(url);
	try {
		return await new Promise<Standing | undefined>((done) => {
			const scripts = new Map<string, string>();
			const send = (id: number, method: string, params: object = {}) => ws.send(JSON.stringify({ id, method, params }));
			const late = setTimeout(() => done(undefined), 4_000);
			const end = (s: Standing | undefined) => { clearTimeout(late); done(s); };
			ws.onerror = () => end(undefined);
			ws.onopen = () => { send(1, "Debugger.enable"); send(2, "Debugger.pause"); setTimeout(() => send(3, "Runtime.evaluate", { expression: "JSON.stringify(process.getActiveResourcesInfo())" }), 1_000); };
			ws.onmessage = (e) => {
				const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: { scriptId: string; url: string; callFrames: Array<{ functionName: string; url: string; location: { scriptId: string; lineNumber: number } }> }; result?: { result?: { value?: string } } };
				if (m.method === "Debugger.scriptParsed") scripts.set(m.params!.scriptId, m.params!.url);
				// Idle, it stops in the question asked below, not in code of its own.
				const inFile = m.params?.callFrames?.some((f) => /^(?:file:|\/)/.test(f.url || scripts.get(f.location.scriptId) || ""));
				if (m.method === "Debugger.paused" && !inFile) send(4, "Debugger.resume");
				if (m.method === "Debugger.paused" && inFile) end({ frames: m.params!.callFrames.map((f): StandFrame => ({ path: decodeURIComponent((f.url || scripts.get(f.location.scriptId) || "").replace(/^file:\/\//, "")), line: f.location.lineNumber + 1, ...(f.functionName ? { name: f.functionName } : {}) })) });
				if (m.id === 3) {
					const open = m.result?.result?.value ?? "";
					// Its own output streams are always there.
					const why = WAITS.filter(([p], i) => i < 4 && p.test(open)).map(([, w]) => w);
					const file = /(\S+\.[cm]?[jt]sx?)\b/.exec(command)?.[1];
					end({ frames: [], ...(why.length ? { waitsFor: `${file ? `The process that ran ${file}` : "It"} had finished its code and stayed open for ${why.join(", and ")}.` } : {}) });
				}
			};
		});
	} finally { ws.close(); }
}
