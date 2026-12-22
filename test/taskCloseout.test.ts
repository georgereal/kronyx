import { describe, expect, it } from "vitest";
import { buildRunCloseout } from "../src/context/compaction/taskCloseout";
import type { SessionEvent } from "../src/harness/core/contracts";

const ev = (seq: number, body: Record<string, unknown>): SessionEvent => ({ seq, at: seq * 100, runId: "r1", ...body }) as SessionEvent;

const workEvents = [
	ev(1, { type: "run.status", status: "running" }),
	ev(2, { type: "task.created", task: { id: "t1", title: "do work", status: "pending", acceptance: { kind: "none" }, dependsOn: [], steps: [] } }),
	ev(3, { type: "tool.requested", callId: "c1", name: "write_file", input: { path: "a.ts" } }),
	ev(4, { type: "tool.finished", callId: "c1", name: "write_file", ok: true, output: "written" }),
	ev(5, { type: "run.status", status: "completed" }),
];

describe("buildRunCloseout objective", () => {
	it("uses the verbatim prompt, never the composed input text", () => {
		const events = [
			ev(0, {
				type: "user.input",
				text: "IDE state (from VS Code):\n- Active file: x.ts\n\nEarlier runs in session \"s\": noise\n\nimplement the login form",
				prompt: "implement the login form",
			}),
			...workEvents.map((e) => ({ ...e, seq: e.seq + 1 })),
		];
		const closeout = buildRunCloseout({ events, sessionId: "s", runId: "r1", outcome: "completed", version: 1 });
		expect(closeout).toBeDefined();
		expect(closeout!.record.objective).toBe("implement the login form");
		expect(closeout!.record.summary).not.toContain("IDE state");
		expect(closeout!.record.summary).not.toContain("Earlier runs");
	});

	it("legacy logs without a prompt field fall back to the tail paragraph, not the full composed text", () => {
		const events = [
			ev(0, {
				type: "user.input",
				text: "Repository guide (AGENTS.md) — conventions\n\nRemembered project facts: fact one\n\nimplement the login form",
			}),
			...workEvents.map((e) => ({ ...e, seq: e.seq + 1 })),
		];
		const closeout = buildRunCloseout({ events, sessionId: "s", runId: "r1", outcome: "completed", version: 1 });
		expect(closeout!.record.objective).toBe("implement the login form");
	});
});
