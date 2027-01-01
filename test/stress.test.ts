/** The stress test that sets how much one reply is asked for: its projects, its climb, and the setting it writes. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { climb, levelOf, requestFor, save, selfCheck, stressProjects, summary, tryOnce, type Kind, type StressProject, type Try } from "../eval/stress";
import { replyFilesFor } from "../src/harness/behaviors/modelLevels";
import { resolveBehaviorProfile } from "../src/harness/behaviors";
import type { ModelPort, ToolCall } from "../src/harness/core/contracts";
// @ts-expect-error a plain script
import { unmeasured } from "../scripts/modelLevels.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "stress-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const behavior = () => resolveBehaviorProfile({ providerId: "test", modelId: "scripted", profile: "eval", autonomy: "l1-scaffolded", autonomySource: "run" });
const says = (toolCalls: ToolCall[], text = ""): ModelPort => ({ complete: async () => ({ text, toolCalls, usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } }) });
const writes = (p: StressProject, n: number): ToolCall[] => p.pieces.slice(0, n).map((x, i) => ({ callId: `w${i}`, name: "write_file", input: { path: x.file, content: readFileSync(path.join(p.dir, "reference", x.file), "utf8") } }));
const result = (kind: Kind, level: number, done = level, right = done): Try => ({ language: "node", kind, level, done, right, wrong: [], inputTokens: 1, outputTokens: 1, seconds: 0 });
const go = (project: StressProject, level: number, model: ModelPort, keep?: string) => tryOnce({ project, level, model, behavior: behavior(), ...(keep ? { keep } : {}) });

describe("stress projects", () => {
	it("accept their own solution, and count neither an untouched file nor the old code", async () => { expect(await selfCheck()).toEqual([]); }, 60_000);
	it.each(stressProjects())("$language $kind: one reply with every item is right; one short, or no call, is not", async (project) => {
		const [all, short, none] = await Promise.all([go(project, 5, says(writes(project, 5))), go(project, 5, says(writes(project, 4))), go(project, 5, says([], "I will write the files."))]);
		expect(all).toMatchObject({ done: 5, right: 5, wrong: [] });
		expect(short).toMatchObject({ done: 4, right: 4, wrong: [`${project.pieces[4]!.file}: not ${project.kind === "files" ? "written" : "changed"}`] });
		expect(none).toMatchObject({ done: 0, right: 0 });
		expect(none.wrong[0]).toBe("no call in the reply");
	}, 60_000);
	it("one wrong file does not count against the files that use it", async () => {
		const p = stressProjects("files").find((x) => x.language === "python")!;
		const calls = writes(p, 3);
		calls[0]!.input = { path: "stock.py", content: "def low(items, limit):\n    return []\n" };
		expect(await go(p, 3, says(calls))).toMatchObject({ done: 3, right: 2 });
	}, 60_000);
	it("a missing import is put right as in a run, and what is really wrong is kept whole", async () => {
		const p = stressProjects("files").find((x) => x.language === "java")!;
		const [call] = writes(p, 1);
		const content = (call!.input as { content: string }).content;
		const bare = content.split("\n").filter((l) => !l.startsWith("import ")).join("\n");
		expect(bare).not.toBe(content);
		expect(await go(p, 1, says([{ ...call!, input: { path: "src/Stock.java", content: bare } }]))).toMatchObject({ done: 1, right: 1, wrong: [] });
		const keep = path.join(dir, "kept");
		const bad = await go(p, 1, says([{ ...call!, input: { path: "src/Stock.java", content: content.replace("low(", "lower(") } }]), keep);
		expect(bad.wrong[0]).toContain("symbol:");
		expect(readFileSync(path.join(keep, "files/src/Stock.java"), "utf8")).toContain("lower(");
		expect(readFileSync(path.join(keep, "events.jsonl"), "utf8")).toContain("model.response");
		expect(existsSync(path.join(keep, "request.json"))).toBe(true);
	}, 60_000);
	it("a file shown in the request can be edited by its line numbers, a command is never run, and no planning is asked for", async () => {
		const p = stressProjects("tasks").find((x) => x.language === "node")!;
		const keep = path.join(dir, "lines");
		const calls: ToolCall[] = [
			{ callId: "a", name: "replace_lines", input: { path: "src/cart.js", start_line: 4, end_line: 4, new_text: "\tfor (let i = 0; i < items.length; i++) sum += items[i].price * items[i].count;" } },
			{ callId: "b", name: "run_command", input: { command: "touch ran.txt" } },
		];
		expect(await go(p, 2, says(calls), keep)).toMatchObject({ done: 1, right: 1 });
		expect(existsSync(path.join(keep, "files/ran.txt"))).toBe(false);
		const asked = JSON.parse(readFileSync(path.join(keep, "request.json"), "utf8"));
		expect(asked.tools).toEqual(expect.arrayContaining(["edit_file", "write_file"]));
		expect(new Set(asked.tools).size).toBe(asked.tools.length);
		expect(asked.tools).not.toContain("task_replace");
		expect(asked.messages).toHaveLength(1);
	}, 60_000);
	it("ask for several files in the words a run uses, and for several tasks as a list", () => {
		const [p] = stressProjects("files");
		expect(requestFor(p!, 1)).not.toContain("in this one reply");
		expect(requestFor(p!, 3)).toContain("Send everything this step needs in this one reply, one call for each file, up to 3 files");
		const tasks = requestFor(stressProjects("tasks")[0]!, 3);
		expect(tasks).toMatch(/1\. .+\n2\. .+\n3\. .+/);
		expect(tasks).toContain("These are 3 separate things.");
	});
	it("a model that cannot be reached is not measured", async () => {
		const tries = await climb({ projects: stressProjects().slice(1, 2), attempt: (project, level) => go(project, level, { complete: async () => { throw new Error("401 invalid key"); } }) });
		expect(tries).toHaveLength(1);
		expect(tries[0]!.failed).toContain("401");
		expect(levelOf(tries, "files")).toBeUndefined();
	}, 60_000);
});

describe("the level", () => {
	const upTo = (files: number, tasks: number) => climb({ attempt: async (p, level) => result(p.kind, level, level > (p.kind === "files" ? files : tasks) ? level - 1 : level) });
	it("is measured for both, in at most 30 replies", async () => {
		const strong = await upTo(5, 5);
		expect(strong).toHaveLength(30);
		expect([levelOf(strong, "files"), levelOf(strong, "tasks")]).toEqual([5, 5]);
		const mixed = await upTo(2, 3);
		expect([levelOf(mixed, "files"), levelOf(mixed, "tasks")]).toEqual([2, 3]);
		expect(summary(mixed, "files")).toBe("1: whole 6/6, right 6/6; 2: whole 6/6, right 12/12; 3: whole 0/6, right 12/18");
		const weak = await upTo(1, 1);
		expect([levelOf(weak, "files"), levelOf(weak, "tasks")]).toEqual([1, 1]);
	});
	const six = (kind: Kind, level: number, right: number, short = 0) => Array.from({ length: 6 }, (_, i) => result(kind, level, i < short ? level - 1 : level, Math.floor(right / 6) + (i < right % 6 ? 1 : 0)));
	it("mistakes that one file has too do not lower it; more of them do", () => {
		const one = six("files", 1, 4);
		expect(levelOf([...one, ...six("files", 3, 12)], "files")).toBe(3);
		expect(levelOf([...one, ...six("files", 3, 10)], "files")).toBe(1);
	});
	it("one reply in six may leave something out, not two; tasks have to be right four times in five", () => {
		expect(levelOf([...six("files", 1, 6), ...six("files", 3, 17, 1)], "files")).toBe(3);
		expect(levelOf([...six("files", 1, 6), ...six("files", 3, 17, 2)], "files")).toBe(1);
		expect(levelOf(six("tasks", 3, 15), "tasks")).toBe(3);
		expect(levelOf(six("tasks", 3, 14), "tasks")).toBe(1);
	});
	it("is saved for the model and read by its runs; a run's own number wins, an unknown model gets one", async () => {
		const file = path.join(dir, "levels.json");
		writeFileSync(file, JSON.stringify({ about: "x", models: { "b/other": { replyFiles: 1, measured: "2026-12-30", files: "" } } }));
		save(file, "acme/quick-1", await upTo(3, 5), "2026-12-31");
		const { models } = JSON.parse(readFileSync(file, "utf8"));
		expect(Object.keys(models)).toEqual(["acme/quick-1", "b/other"]);
		expect(models["acme/quick-1"]).toMatchObject({ replyFiles: 3, replyTasks: 5 });
		expect(replyFilesFor("quick-1", undefined, models)).toEqual({ files: 3, source: "measured" });
		expect(replyFilesFor("acme/quick-1", 2, models)).toEqual({ files: 2, source: "run" });
		expect(replyFilesFor("acme/slow", undefined, models)).toEqual({ files: 1, source: "default" });
		expect(unmeasured(["acme/quick-1", "acme/slow", "acme/slow"], models)).toEqual(["acme/slow"]);
	});
});
