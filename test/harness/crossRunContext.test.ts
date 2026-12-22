import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ToolCall, ToolPort } from "../../src/harness/core/contracts";
import type { EventBody, SessionEvent } from "../../src/harness/core/contracts/events";
import { fitTranscript, transcriptOf } from "../../src/context/adapters/harnessRecap";
import { countTokens } from "../../src/context/budget/tokenCounter";
import { resolveBehaviorProfile } from "../../src/harness/behaviors";
import type { AutonomyTier } from "../../src/harness/control/types";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project, type Message } from "../../src/harness/core/projections";

type Turn = { text?: string; calls?: Array<{ name: string; input: unknown }> };

const tools: ToolPort = {
	specs: () => ["read_file", "write_file", "run_command"].map((name) => ({ name, description: "", inputSchema: { type: "object" } })),
	execute: async (name) => {
		if (name === "read_file") return { ok: true, output: "lines 1-2 of 2\n1| RETRY_LIMIT = 7\n2| x" };
		if (name === "run_command") return { ok: false, output: "exit 1\nTypeError: session is undefined at auth.ts:42" };
		return { ok: true, output: "Wrote file" };
	},
};

/** One chat session: every run gets a fresh loop over the same durable log, as the IDE and cloud hosts do. */
function session(autonomy: AutonomyTier) {
	const log = new MemoryEventLog(() => 1);
	let id = 0;
	return {
		log,
		async run(runId: string, prompt: string, script: Turn[], context?: string) {
			const requests: ModelRequest[] = [];
			const model: ModelPort = {
				async complete(request) {
					requests.push(request);
					const next = script.shift();
					if (!next) throw new Error("model called more times than scripted");
					return { text: next.text ?? "", toolCalls: (next.calls ?? []).map((c): ToolCall => ({ callId: `call-${id++}`, ...c })) };
				},
			};
			const behavior = resolveBehaviorProfile({ providerId: "anthropic", modelId: "claude-sonnet", autonomy });
			const loop = new HarnessLoop({ runId, sessionId: "s", log, model, tools, behavior });
			await loop.recover();
			const outcome = await loop.run(prompt, context);
			return { outcome, loop, first: JSON.stringify(requests[0]!.messages) };
		},
	};
}

describe.each(["l1-scaffolded", "l2-guided", "l3-autonomous"] as const)("context across runs (%s)", (tier) => {
	it("a follow-up sees the whole previous answer, file content and error text", async () => {
		const s = session(tier);
		const one = await s.run("r1", "Look at auth and propose options. Never add dependencies.", [
			{ text: "reading", calls: [{ name: "read_file", input: { path: "auth.ts" } }] },
			{ calls: [{ name: "run_command", input: { command: "npm test" } }] },
			{ text: `${"Background on the current design. ".repeat(40)}\nOption 3: rotate refresh tokens in Redis.` },
		]);
		expect(one.outcome.status).toBe("completed");
		const two = await s.run("r2", "Go with option 3", [{ text: "ok" }]);
		expect(two.first).toContain("Never add dependencies");
		expect(two.first).toContain("Option 3: rotate refresh tokens in Redis");
		expect(two.first).toContain("RETRY_LIMIT = 7");
		expect(two.first).toContain("session is undefined at auth.ts:42");
		const events = await s.log.read();
		expect(events.some((e) => e.type === "context.closeout")).toBe(true);
		expect(events.some((e) => e.type === "context.recap" || e.type === "context.compaction")).toBe(false);
	});

	it("a paused run's requirement survives the completion of the run that answered it", async () => {
		const s = session(tier);
		const one = await s.run("p1", "Build the login page. It must support SSO.", [
			{ text: "writing", calls: [{ name: "write_file", input: { path: "login.ts", content: "x" } }] },
			{ calls: [{ name: "ask_user", input: { questions: [{ question: "Which provider?" }] } }] },
		]);
		expect(one.outcome.status).toBe("paused");
		const two = await s.run("p2", "Use Okta", [{ calls: [{ name: "write_file", input: { path: "okta.ts", content: "y" } }] }, { text: "Done, added Okta." }]);
		expect(two.outcome.status).toBe("completed");
		const three = await s.run("p3", "Now add logout", [{ text: "ok" }]);
		expect(three.first).toContain("must support SSO");
		expect(three.first).toContain("Use Okta");
	});
});

describe("session history bookkeeping", () => {
	const ev = (seq: number, body: EventBody) => ({ ...body, seq, at: seq, runId: "r" }) as SessionEvent;

	it("keeps injected context only for the newest run", async () => {
		const s = session("l2-guided");
		await s.run("r1", "first request", [{ text: "ok" }], "GUIDE v1");
		await s.run("r2", "second request", [{ text: "ok" }], "GUIDE v2");
		const three = await s.run("r3", "third request", [{ text: "ok" }], "GUIDE v3");
		expect(three.first.match(/GUIDE v\d/g)).toEqual(["GUIDE v3"]);
		for (const text of ["first request", "second request", "third request"]) expect(three.first).toContain(text);
	});

	it("starts the next run with clean loop control", async () => {
		const s = session("l1-scaffolded");
		const read = { calls: [{ name: "read_file", input: { path: "auth.ts" } }] };
		await s.run("r1", "look", [read, { text: "seen" }]);
		const state = project(await s.log.read());
		expect(state).toMatchObject({ history: [], strikes: 0, stripNext: false });
	});

	it("ignores task-closeout recaps in older logs, so those sessions regain their history", () => {
		const state = project([
			ev(1, { type: "user.input", text: "must support SSO" }),
			ev(2, { type: "context.recap", covers: 1, text: "Closeout of prior run", scope: "task_closeout" }),
		]);
		expect(state.recap).toBeUndefined();
		expect(state.messages).toMatchObject([{ kind: "user", text: "must support SSO" }]);
	});

	it("fits the recap transcript to the budget: tighter caps first, then the oldest part only", () => {
		const chunk = Array.from({ length: 40 }, (_, i): Message => ({ kind: "tool", callId: `c${i}`, name: "read_file", ok: true, output: "alpha beta ".repeat(300), seq: i + 1 }));
		expect(fitTranscript(undefined, chunk, 1_000_000)).toEqual({ chunk, lineCap: 1500 });
		const capped = fitTranscript(undefined, chunk, 6000);
		expect(capped.chunk).toHaveLength(40);
		expect(capped.lineCap).toBeLessThan(1500);
		const partial = fitTranscript(undefined, chunk, 500);
		expect(partial.chunk.length).toBeLessThan(40);
		expect(partial.chunk[0]).toBe(chunk[0]);
		expect(countTokens(transcriptOf(undefined, partial.chunk, partial.lineCap))).toBeLessThanOrEqual(500);
	});
});
