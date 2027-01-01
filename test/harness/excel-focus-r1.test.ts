import { describe, expect, it } from "vitest";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { acceptanceProblem, repairAcceptanceCommand, sentenceFrom } from "../../src/harness/core/taskLedger";

describe("an acceptance that goes on as a sentence", () => {
	it.each([
		["mvn test passes, XSSFWorkbook, cached/evaluated values, preserved", "mvn test"],
		["npm test passes", "npm test"],
		["pytest tests/test_rows.py succeeds", "pytest tests/test_rows.py"],
		["./gradlew test must be green", "./gradlew test"],
	])("%s", (said, command) => {
		expect(acceptanceProblem(said)).toMatch(/sentence/);
		expect(repairAcceptanceCommand(said)).toBe(command);
	});
	it("one with no command in it cannot be repaired", () => {
		expect(repairAcceptanceCommand("All tests pass and the output is kept")).toBeUndefined();
	});
	it.each(["pytest -k 'reads, writes and passes'", "npm test -- --grep \"works without a header\"", "mvn -Dtest=RowTest,CellTest test", "go test ./...", "python3 -m unittest discover -s tests"])("%s is a command", (c) => {
		expect(sentenceFrom(c)).toBe(-1);
		expect(acceptanceProblem(c)).toBeUndefined();
	});
});

describe("research on a requirement that is not met", () => {
	const run = async (first: { name: string; input: unknown }) => {
		const calls = [first, ...Array.from({ length: 3 }, () => ({ name: "run_command", input: { command: "mvn -q compile" } }))];
		let n = 0;
		const model = { async complete() { const c = calls[n++]; return { text: c ? "" : "Done.", toolCalls: c ? [{ callId: `c${n}`, ...c }] : [], usage: { inputTokens: 1, outputTokens: 1 } }; } };
		const tools = { specs: () => ["write_file", "run_command", "read_file"].map((name) => ({ name, description: "", inputSchema: {} })), execute: async (name: string) => ({ ok: true, output: `${name} ok ${n}` }) };
		const log = new MemoryEventLog(() => 1);
		const loop = new HarnessLoop({
			runId: "r", log, model, tools, writable: true, behavior: defaultBehavior(), limits: { maxTurns: 6 },
			verifier: { check: async () => ({ ok: true, detail: "" }) },
			referenceProbe: { referencedBy: async () => ["src/main/java/x/Reader.java"] },
			research: { research: async () => ({ source: "web", facts: "BigBook writes large files.", citations: ["https://example.org"] }) },
		} as never);
		await loop.run("Stream the rows. Done means the production read path no longer constructs a full BigBook.");
		return log.read();
	};
	it("waits until something was written", async () => {
		const events = await run({ name: "read_file", input: { path: "a" } });
		expect(events.filter((e) => e.type === "research.requested")).toEqual([]);
	});
	it("is a lead then, not an instruction", async () => {
		const events = await run({ name: "write_file", input: { path: "src/main/java/x/Reader.java", content: "class Reader {}" } });
		expect(events.filter((e) => e.type === "research.requested")).toHaveLength(1);
		const said = JSON.stringify(events.filter((e) => e.type === "steer.note"));
		expect(said).toContain("From a web search on doing this without `new BigBook(…)`");
		expect(said).not.toContain("Use this approach");
	});
});
