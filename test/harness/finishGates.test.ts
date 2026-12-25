import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelPort, ModelRequest, ModelResponse, ToolCall, ToolPort, ToolResult, ToolSpec, VerifierPort } from "../../src/harness/core/contracts";
import type { ReferenceProbe } from "../../src/harness/core/policies/references";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop, type HarnessLimits } from "../../src/harness/core/loop";
import { broadenTestCommand, isProductionPath } from "../../src/harness/tools/finishGates";
import { createFsReferenceProbe } from "../../src/harness/tools/referenceProbe";

function scriptedModel(script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>) {
	const requests: ModelRequest[] = [];
	const model: ModelPort = {
		async complete(request) {
			requests.push(request);
			const next = script.shift();
			if (!next) throw new Error("model called more times than scripted");
			return { text: next.text ?? "", toolCalls: next.calls ?? next.toolCalls ?? [], usage: next.usage ?? { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } };
		},
	};
	return { model, requests, remaining: () => script.length };
}

const call = (callId: string, name: string, input: unknown): ToolCall => ({ callId, name, input });
const finish = (text = "done") => ({ text, calls: [] as ToolCall[] });
const acting = (...calls: ToolCall[]) => ({ text: "", calls });

function fakeTools(specs: ToolSpec[] = [], handler: (name: string, input: unknown) => ToolResult | Promise<ToolResult> = () => ({ ok: true, output: "ok" })) {
	const tools: ToolPort = {
		specs: () => specs,
		execute: async (name, input) => handler(name, input),
	};
	return tools;
}

const spec = (name: string): ToolSpec => ({ name, description: "", inputSchema: {} });
const writeSpec = spec("write_file");
const editSpec = spec("edit_file");
const noopSpec = spec("noop");

const passingVerifier: VerifierPort = { check: async () => ({ ok: true, detail: "suite passed" }) };

function harness(opts: {
	script: Array<Partial<ModelResponse> & { calls?: ToolCall[] }>;
	verifier?: VerifierPort;
	tools?: ToolPort;
	limits?: Partial<HarnessLimits>;
	referenceProbe?: ReferenceProbe;
	nudgeWrites?: boolean;
	writable?: boolean;
}) {
	const scripted = scriptedModel(opts.script);
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({
		runId: "run-1",
		log,
		model: scripted.model,
		tools: opts.tools ?? fakeTools(),
		verifier: opts.verifier,
		limits: opts.limits,
		...(opts.referenceProbe ? { referenceProbe: opts.referenceProbe } : {}),
		...(opts.nudgeWrites !== undefined ? { nudgeWrites: opts.nudgeWrites } : {}),
		...(opts.writable !== undefined ? { writable: opts.writable } : {}),
	});
	return { loop, log, scripted };
}

const writeFileTools = fakeTools([writeSpec, editSpec, noopSpec], (name, input) => {
	const p = String((input as { path?: string }).path ?? "");
	if (name === "write_file") return { ok: true, output: `Created ${p} (12 lines).` };
	if (name === "edit_file") return { ok: true, output: `Applied 1 edit to ${p}` };
	return { ok: true, output: "ok" };
});

const writePilot = acting(call("w1", "write_file", { path: "src/main/java/p/Pilot.java", content: "class Pilot {}" }));
const steerNotes = (events: { type: string; rule?: string; text?: string }[], rule: string) => events.filter((e) => e.type === "steer.note" && e.rule === rule);

describe("integration-gap finish gate", () => {
	it("refuses the stop twice, then pauses — never completed", async () => {
		const { loop, log } = harness({
			tools: writeFileTools,
			referenceProbe: { referencedBy: async () => [] },
			script: [writePilot, finish(), finish(), finish()],
		});
		const outcome = await loop.run("stream the input incrementally");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/^integration gap: new production code unreachable from existing code: src\/main\/java\/p\/Pilot\.java/);
		const events = await log.read();
		const notes = steerNotes(events, "finish.integration-gap");
		expect(notes.length).toBe(3);
		expect(notes[0]!.text).toContain("src/main/java/p/Pilot.java");
		expect(notes[2]!.text).toMatch(/^The run is paused, not complete:/);
		expect(events.filter((e) => e.type === "stop.refused").length).toBe(2);
		expect(events.some((e) => e.type === "run.status" && e.status === "completed")).toBe(false);
	});

	it("completes once the model edits a pre-existing production file", async () => {
		const { loop, log } = harness({
			tools: writeFileTools,
			referenceProbe: { referencedBy: async () => [] },
			script: [writePilot, finish(), acting(call("e1", "edit_file", { path: "src/main/java/p/Existing.java", edits: [] })), finish()],
		});
		const outcome = await loop.run("stream the input incrementally");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(steerNotes(events, "finish.integration-gap").length).toBe(1);
	});

	it("completes when the probe finds a production reference to the new file", async () => {
		const { loop } = harness({
			tools: writeFileTools,
			referenceProbe: { referencedBy: async (symbol) => (symbol === "Pilot" ? ["src/main/java/p/Existing.java"] : []) },
			script: [writePilot, finish()],
		});
		const outcome = await loop.run("stream the input incrementally");
		expect(outcome.status).toBe("completed");
	});

	it("stays off when no probe is supplied", async () => {
		const { loop } = harness({ tools: writeFileTools, script: [writePilot, finish()] });
		const outcome = await loop.run("stream the input incrementally");
		expect(outcome.status).toBe("completed");
	});

	it("never orphans a stem the user named in the task text", async () => {
		const { loop } = harness({
			tools: writeFileTools,
			referenceProbe: { referencedBy: async () => [] },
			script: [writePilot, finish()],
		});
		const outcome = await loop.run("add a new standalone Pilot for streaming");
		expect(outcome.status).toBe("completed");
	});

	it("ignores created test files entirely", async () => {
		const { loop } = harness({
			tools: writeFileTools,
			referenceProbe: { referencedBy: async () => [] },
			script: [acting(call("w1", "write_file", { path: "src/test/java/p/PilotTest.java", content: "class PilotTest {}" })), finish()],
		});
		const outcome = await loop.run("stream the input incrementally");
		expect(outcome.status).toBe("completed");
	});

	it("still gates files that only reference each other", async () => {
		const { loop } = harness({
			tools: writeFileTools,
			referenceProbe: {
				referencedBy: async (symbol) =>
					symbol === "Pilot" ? ["src/main/java/p/Helper.java"] : ["src/main/java/p/Pilot.java"],
			},
			script: [
				writePilot,
				acting(call("w2", "write_file", { path: "src/main/java/p/Helper.java", content: "class Helper {}" })),
				finish(),
				finish(),
				finish(),
			],
		});
		const outcome = await loop.run("stream the input incrementally");
		expect(outcome.status).toBe("paused");
		expect(outcome.reason).toMatch(/^integration gap:/);
	});
});

describe("full-suite finish gate", () => {
	it("reopens a task whose filtered acceptance passed but broad suite fails, then completes once green", async () => {
		const seen: string[] = [];
		let broadenedRuns = 0;
		const verifier: VerifierPort = {
			check: async (task) => {
				const command = task.acceptance.kind === "command" ? task.acceptance.command : "";
				seen.push(command);
				if (command === "mvn -q test") {
					broadenedRuns++;
					return broadenedRuns === 1 ? { ok: false, detail: "2 tests failed in OtherSuite" } : { ok: true, detail: "all green" };
				}
				return { ok: true, detail: "filtered suite passed" };
			},
		};
		const { loop, log } = harness({
			tools: fakeTools([noopSpec]),
			verifier,
			script: [
				acting(call("c-t1", "task_create", { id: "t1", title: "stream impl", acceptance: { kind: "command", command: "mvn -q test -Dtest=Foo" }, steps: [{ id: "s1", text: "do the work" }] })),
				finish("done"),
				finish('{"steps":[{"task":"t1","step":"s1","done":true,"reason":"done"}]}'),
				acting(call("fix", "noop", {})),
				acting(call("u1", "task_update", { id: "t1", status: "done" })),
				finish("really done"),
			],
		});
		const outcome = await loop.run("implement streaming");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(steerNotes(events, "finish.full-suite").length).toBe(1);
		expect(steerNotes(events, "finish.full-suite")[0]!.text).toContain("`mvn -q test`");
		expect(events.some((e) => e.type === "task.updated" && e.id === "t1" && e.to === "in_progress")).toBe(true);
		expect(events.some((e) => e.type === "verifier.result" && e.command === "mvn -q test" && e.ok)).toBe(true);
		expect(seen).toContain("mvn -q test");
	});

	it("does not run extra verifier checks for an unfiltered acceptance", async () => {
		const seen: string[] = [];
		const verifier: VerifierPort = {
			check: async (task) => {
				seen.push(task.acceptance.kind === "command" ? task.acceptance.command : "");
				return { ok: true, detail: "ok" };
			},
		};
		const { loop } = harness({
			tools: fakeTools([noopSpec]),
			verifier,
			script: [
				acting(call("c-t1", "task_create", { id: "t1", title: "work", acceptance: { kind: "command", command: "npm test" }, steps: [{ id: "s1", text: "work" }] })),
				finish("done"),
				finish('{"steps":[{"task":"t1","step":"s1","done":true,"reason":"done"}]}'),
			],
		});
		const outcome = await loop.run("do work");
		expect(outcome.status).toBe("completed");
		expect(seen).toEqual(["npm test"]);
	});
});

describe("closeBoard", () => {
	it("does not emit finish.evidence-unmatched for stale (superseded) tasks", async () => {
		const tools = fakeTools([writeSpec, noopSpec], (name, input) =>
			name === "write_file" ? { ok: true, output: `Overwrote ${String((input as { path?: string }).path)} (3 lines).` } : { ok: true, output: "ok" },
		);
		const { loop, log } = harness({
			tools,
			verifier: passingVerifier,
			nudgeWrites: true,
			script: [
				acting(call("c-t1", "task_create", { id: "t1", title: "old plan", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "run noop", signal: { tool: "noop" } }] })),
				acting(call("tr", "task_replace", { tasks: [{ id: "t2", title: "new plan", acceptance: { kind: "none" }, steps: [{ id: "s1", text: "write a note" }] }] })),
				acting(call("w", "write_file", { path: "notes.md", content: "hi" })),
				finish("done"),
				finish('{"steps":[{"task":"t2","step":"s1","done":true,"reason":"written"}]}'),
			],
		});
		const outcome = await loop.run("do the thing");
		expect(outcome.status).toBe("completed");
		const events = await log.read();
		expect(steerNotes(events, "finish.evidence-unmatched").length).toBe(0);
	});
});

describe("broadenTestCommand", () => {
	const cases: Array<[string, string | undefined]> = [
		["mvn -q test -Dtest=Foo", "mvn -q test"],
		["mvn -q test -Dtest=Foo,Bar test", "mvn -q test"],
		["mvn verify -Dit.test=FooIT", "mvn verify"],
		['mvn -Dtest="Foo Bar" test', "mvn test"],
		["mvn test -Dtest='Foo' -Dit.test=Baz", "mvn test"],
		["./gradlew test --tests com.Foo --tests=com.Bar", "./gradlew test"],
		['./gradlew test --tests "com.Foo slow"', "./gradlew test"],
		['npx jest -t "my test"', "npx jest"],
		["npx vitest --testNamePattern=foo", "npx vitest"],
		["npx vitest --testNamePattern foo", "npx vitest"],
		['pytest -k "not slow" tests/', "pytest tests/"],
		["go test -run=Foo ./...", "go test ./..."],
		["go test -run Foo ./...", "go test ./..."],
		['mocha --grep "foo bar"', "mocha"],
		["mocha --grep=foo", "mocha"],
		["mvn test -Dtest=Foo && mvn verify", "mvn test && mvn verify"],
		// nothing to strip
		["npm test", undefined],
		["mvn -q test", undefined],
		["pytest tests/", undefined],
		["go test ./...", undefined],
		["./gradlew build", undefined],
	];
	for (const [input, expected] of cases) {
		it(JSON.stringify(input), () => {
			expect(broadenTestCommand(input)).toBe(expected);
		});
	}
});

describe("isProductionPath", () => {
	const cases: Array<[string, boolean]> = [
		["src/main/java/p/Pilot.java", true],
		["src/main/java/p/Existing.java", true],
		["src/util/helper.ts", true],
		["lib/thing.py", true],
		["src/test/java/p/PilotTest.java", false],
		["src/main/java/p/PilotTest.java", false],
		["src/main/java/p/PilotTests.java", false],
		["src/main/java/p/FooIT.java", false],
		["src/foo.test.ts", false],
		["src/foo.spec.ts", false],
		["src/__tests__/x.ts", false],
		["pkg/foo_test.go", false],
		["scripts/test_x.py", false],
		["scripts/x_test.py", false],
		["docs/guide.ts", false],
		["README.md", false],
		["tests/helper.java", false],
	];
	for (const [input, expected] of cases) {
		it(input, () => {
			expect(isProductionPath(input)).toBe(expected);
		});
	}
});

describe("createFsReferenceProbe", () => {
	it("finds whole-word references, skips node_modules, honors exclude and extensions", async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "kronyx-probe-"));
		mkdirSync(path.join(root, "src"), { recursive: true });
		mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
		writeFileSync(path.join(root, "src", "Pilot.ts"), "export class Pilot {}");
		writeFileSync(path.join(root, "src", "a.ts"), "import { Pilot } from './Pilot';\nnew Pilot();");
		writeFileSync(path.join(root, "src", "b.ts"), "const PilotX = 1; const xPilot = 2;");
		writeFileSync(path.join(root, "src", "c.py"), "Pilot = object()");
		writeFileSync(path.join(root, "node_modules", "dep", "d.ts"), "export const Pilot = 3;");
		const probe = createFsReferenceProbe(root);
		const hits = await probe.referencedBy("Pilot", { exclude: ["src/Pilot.ts"], extensions: ["ts", "tsx", "js", "jsx", "mjs", "cjs"] });
		expect(hits).toEqual(["src/a.ts"]);
	});
});
