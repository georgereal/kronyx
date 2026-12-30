import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SessionEvent } from "../../src/harness/core/contracts/events";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { initialState, reduce } from "../../src/harness/core/projections";

const java = spawnSync("javac", ["-version"]).status === 0;

// nemotron adv-focus-r31's shape: the parser is right, the formatter after it divides a long.
it.skipIf(!java)("runs every method the wrong value passed through and names the one that is wrong", async () => {
	const root = mkdtempSync(join(tmpdir(), "probe-"));
	const path = "src/main/java/x/T.java";
	const src = [
		"package x;", "public class T {", "  public static void main(String[] a) {", '    String[] row = "https://x/beta,beta,1.5 MB".split(",");', "    long bytes = parseSize(row[2]);", "    String out = formatSize(bytes);",
		'    System.out.printf("[%s](%s),%s,%s\\n", row[1], row[0], row[1], out);', "  }",
		"  static long parseSize(String s) {", '    return (long) (Double.parseDouble(s.split(" ")[0]) * 1024 * 1024);', "  }",
		"  static String formatSize(long bytes) {", "    long size = bytes;", "    int u = 0;", "    while (size >= 1024) {", "      size /= 1024;", "      u++;", "    }", '    return String.format("%.2f %s", (double) size, new String[] {"B", "KB", "MB"}[u]);', "  }", "}",
	].join("\n");
	mkdirSync(join(root, "src/main/java/x"), { recursive: true });
	mkdirSync(join(root, "target/classes"), { recursive: true });
	writeFileSync(join(root, path), src);
	execFileSync("javac", ["-d", "target/classes", path], { cwd: root });
	const command = "java -cp target/classes x.T repos.csv";
	const printed = execFileSync("java", ["-cp", "target/classes", "x.T"], { cwd: root, encoding: "utf8" }).trim();
	const want = "[beta](https://x/beta),beta,1.50 MB";
	expect(printed).toBe("[beta](https://x/beta),beta,1.00 MB");
	const detail = `output lacks "${want}"\n${printed}`;
	const events: object[] = [
		{ type: "user.input", text: "go" },
		{ type: "requirements.set", keyed: true, requirements: [{ id: "r1", text: "Print the rows", checks: [], protectedFiles: [] }] },
		{ type: "task.created", task: { id: "t1", title: "x", acceptance: { kind: "none" }, dependsOn: [], covers: ["r1"], checks: [{ kind: "run", command, expect: [want] }], status: "pending", evidence: [], runId: "r", steps: [] } },
		{ type: "model.response", text: "", toolCalls: [{ callId: "w", name: "write_file", input: { path, content: src } }] },
		{ type: "tool.requested", callId: "w", name: "write_file", input: { path, content: src } },
		{ type: "tool.finished", callId: "w", name: "write_file", ok: true, output: `Created ${path}` },
		{ type: "check.result", taskId: "t1", check: 0, command, ok: false, detail },
	];
	const log = new MemoryEventLog(() => 1);
	const loop = new HarnessLoop({
		runId: "r", log, writable: true, workspaceRoot: root,
		tools: { specs: () => [], execute: async () => ({ ok: true, output: "" }) },
		model: { complete: async () => ({ text: "", toolCalls: [] }) },
		verifier: { check: async (t) => { const r = spawnSync("bash", ["-c", (t.acceptance as { command: string }).command], { cwd: root, encoding: "utf8" }); return { ok: r.status === 0, detail: r.stdout + r.stderr }; } },
	});
	const inner = loop as unknown as { emit(e: object): Promise<void>; probeTraceMethod(c: string, d: string, seq: number): Promise<boolean> };
	for (const e of events) await inner.emit(e);
	expect(await inner.probeTraceMethod(command, detail, -1)).toBe(true);
	const probes = (await log.read()).filter((e): e is Extract<SessionEvent, { type: "value.probe" }> => e.type === "value.probe");
	expect(probes.map((p) => [p.method, p.returned, p.right])).toEqual([["formatSize", "1.00 MB", false]]);
	expect(probes[0]!.why).toContain("Line 16 `size /= 1024;` divides a whole number (`size` is a `long`)");
	expect((await log.read()).reduce(reduce, initialState()).requirements?.valueProbes).toBeDefined();
	// Measured on this code already: not run again.
	expect(await inner.probeTraceMethod(command, detail, -1)).toBe(false);
}, 30_000);
