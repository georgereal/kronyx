import { describe, expect, it } from "vitest";
import { initialState, type HarnessState, type Message } from "../../src/harness/core/projections";
import { collectWorkingFiles } from "../../src/context/adapters/harnessProjection";
import { isNoMatchExit, normalizeToolResult } from "../../src/context/ingest/normalizeToolResult";

const user = (text: string, seq: number): Message => ({ kind: "user", text, seq });
const ask = (callId: string, name: string, input: unknown, seq: number): Message =>
	({ kind: "assistant", text: "", toolCalls: [{ callId, name, input }], seq }) as Message;
const result = (callId: string, name: string, output: string, seq: number, ok = true): Message =>
	({ kind: "tool", callId, name, ok, output, seq }) as Message;
const readOut = (path: string, body: string[]) =>
	`${path} (lines 1-${body.length} of ${body.length}).\n${body.map((l, i) => `${i + 1}| ${l}`).join("\n")}`;
const stateWith = (messages: Message[]): HarnessState => ({ ...initialState(), messages });

const BIG = Array.from({ length: 40 }, (_, i) => `line ${i} of a big file`);
const SMALL = ["<project>", "  <artifactId>kronyx</artifactId>", "</project>"];

describe("small read-only files keep a pin when written files fill the slots", () => {
	// Three written files take every slot of a 3-file budget; a 3-line config was read after them.
	const messages: Message[] = [
		user("fix the reader", 1),
		ask("w1", "write_file", { path: "A.java", content: BIG.join("\n") }, 2),
		result("w1", "write_file", "ok", 3),
		ask("w2", "write_file", { path: "B.java", content: BIG.join("\n") }, 4),
		result("w2", "write_file", "ok", 5),
		ask("w3", "write_file", { path: "C.java", content: BIG.join("\n") }, 6),
		result("w3", "write_file", "ok", 7),
		ask("r1", "read_file", { path: "pom.xml" }, 8),
		result("r1", "read_file", readOut("pom.xml", SMALL), 9),
	];
	const inputs = new Map<string, unknown>([
		["w1", { path: "A.java", content: BIG.join("\n") }],
		["w2", { path: "B.java", content: BIG.join("\n") }],
		["w3", { path: "C.java", content: BIG.join("\n") }],
		["r1", { path: "pom.xml" }],
	]);

	it("scope all: the small read file is pinned beside the written files", () => {
		const files = collectWorkingFiles(stateWith(messages), inputs, { maxFiles: 3, maxChars: 200_000, maxFileChars: 25_000, smallReads: true });
		const paths = files.map((f) => f.path);
		expect(paths).toContain("pom.xml");
		expect(paths.filter((p) => p.endsWith(".java"))).toHaveLength(3);
	});

	it("without the opt-in the maxFiles cap stays strict", () => {
		const files = collectWorkingFiles(stateWith(messages), inputs, { maxFiles: 3, maxChars: 200_000, maxFileChars: 25_000 });
		expect(files.map((f) => f.path)).not.toContain("pom.xml");
	});

	it("scope written (the l1 tier) does not add read-only files", () => {
		const files = collectWorkingFiles(stateWith(messages), inputs, { maxFiles: 3, maxChars: 200_000, maxFileChars: 25_000, scope: "written" });
		expect(files.map((f) => f.path)).not.toContain("pom.xml");
	});

	it("a large read-only file is never added by the allowance", () => {
		const big: Message[] = [
			...messages.slice(0, 8),
			ask("r2", "read_file", { path: "Huge.java" }, 10),
			result("r2", "read_file", readOut("Huge.java", Array.from({ length: 300 }, (_, i) => `x${i}`)), 11),
		];
		const inp = new Map(inputs);
		inp.set("r2", { path: "Huge.java" });
		const files = collectWorkingFiles(stateWith(big), inp, { maxFiles: 3, maxChars: 500_000, maxFileChars: 500_000, smallReads: true });
		expect(files.map((f) => f.path)).not.toContain("Huge.java");
	});
});

describe("a shell search that finds nothing is an empty result, not an error", () => {
	it("isNoMatchExit: a final grep/rg exiting 1 is a no-match", () => {
		expect(isNoMatchExit("ls && grep -n 'x' Foo.java", "tool error: exit 1\nREADME.md\nFoo.java")).toBe(true);
		expect(isNoMatchExit("rg -n 'needle' src", "tool error: exit 1\n")).toBe(true);
	});

	it("isNoMatchExit: exit 1 from another command, or any other exit code, stays a failure", () => {
		expect(isNoMatchExit("mvn -q test", "tool error: exit 1\nBUILD FAILURE")).toBe(false);
		expect(isNoMatchExit("grep -n x a.txt", "tool error: exit 2\ngrep: a.txt: No such file")).toBe(false);
		expect(isNoMatchExit(undefined, "tool error: exit 1\n")).toBe(false);
	});

	it("the envelope classifies the no-match search as negative evidence with retention intact", () => {
		const env = normalizeToolResult({
			toolExecutionId: "t1",
			toolName: "run_command",
			input: { command: "ls && grep -n 'x' Foo.java" },
			output: "tool error: exit 1\nREADME.md\nFoo.java",
			ok: false,
		} as never);
		expect(env.outcome).toBe("negative");
	});

	it("the envelope still classifies a real build failure as an error", () => {
		const env = normalizeToolResult({
			toolExecutionId: "t2",
			toolName: "run_command",
			input: { command: "mvn -q test" },
			output: "tool error: exit 1\nBUILD FAILURE",
			ok: false,
		} as never);
		expect(env.outcome).toBe("error");
	});
});
