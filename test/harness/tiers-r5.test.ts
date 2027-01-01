/** Fixes from the second round of three simple projects (nemotron tiers-r5). */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelPort, SessionEvent, ToolCall } from "../../src/harness/core/contracts";
import { defaultBehavior } from "../../src/harness/core/behavior";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import { project } from "../../src/harness/core/projections";
import { resolveRunControl } from "../../src/harness/control/resolve";
import { testIsFor } from "../../src/harness/planning/planChecks";
import { FETCH_WAITS, retryFetch } from "../../src/harness/tools/fetchRetry";
import { leavesNothing, saysInPlace } from "../../src/harness/tools/inPlace";
import { notCommand } from "../../src/harness/tools/notCommand";
import { createFsWorkspaceObserver } from "../../src/harness/tools/workspaceObserver";
import { nextMoveLine } from "../../src/context/adapters/harnessProjection";
import { toolInputsByCallId } from "../../src/context/adapters/harnessProjection";
import { fetchFailure, isFetching } from "../../src/languages/fetch";

const TIMED_OUT = `Downloading https://services.gradle.org/distributions/gradle-9.7.1-bin.zip

Exception in thread "main" java.io.IOException: Downloading from https://services.gradle.org/distributions/gradle-9.7.1-bin.zip failed: timeout (10000ms)
	at org.gradle.wrapper.Install.forceFetch(SourceFile:4)
	at org.gradle.wrapper.GradleWrapperMain.main(SourceFile:67)
Caused by: java.net.SocketTimeoutException: Connect timed out`;
const waits = FETCH_WAITS.ms;
beforeAll(() => { FETCH_WAITS.ms = [0, 0]; });
afterAll(() => { FETCH_WAITS.ms = waits; });

describe("a download that fails", () => {
	it("is told from a failing build", () => {
		expect(fetchFailure(TIMED_OUT)?.what).toBe("https://services.gradle.org/distributions/gradle-9.7.1-bin.zip");
		expect(fetchFailure("> Task :test FAILED\nRoomTest > opens FAILED\n  java.net.ConnectException: Connection refused\nBUILD FAILED")).toBeUndefined();
		expect(isFetching("Downloading https://x/gradle.zip\n.....10%.....20%..")).toBe(true);
	});
	it("is tried three times, and a run that works ends it", async () => {
		let n = 0;
		expect(await retryFetch(async () => (++n < 3 ? TIMED_OUT : "BUILD SUCCESSFUL"), (o) => o)).toBe("BUILD SUCCESSFUL");
		n = 0;
		await retryFetch(async () => { n++; return TIMED_OUT; }, (o) => o);
		expect(n).toBe(3);
	});

});

const WRAPPER = "gradle/wrapper/gradle-wrapper.properties";
const url = (v: string) => `distributionUrl=https\\://services.gradle.org/distributions/gradle-${v}-bin.zip\n`;

/** A Gradle project whose build cannot be downloaded while `down` says so. */
async function run(over: { down: () => boolean; onContinue?: () => Promise<boolean>; during?: (root: string) => void; content?: string; file?: string; turns?: number }) {
	const root = mkdtempSync(path.join(tmpdir(), "tiers-r5-"));
	const put = (f: string, t: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); };
	put(WRAPPER, url("8.14.3")); put("gradlew", ""); put("build.gradle", "plugins { id 'java' }\n"); put("src/main/java/A.java", "class A {}\n");
	const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root });
	git("init", "-q"); git("add", "."); git("commit", "-qm", "x");
	try {
		const log = new MemoryEventLog(() => 0);
		const said: Array<{ text: string; call?: ToolCall }> = [
			{ text: "", call: { callId: "r", name: "read_file", input: { path: "src/main/java/A.java" } } },
			{ text: "", call: { callId: "w", name: "write_file", input: { path: over.file ?? "src/main/java/A.java", content: over.content ?? "class A { int a; }\n" } } },
		];
		let turns = 0;
		const model: ModelPort = { complete: async () => { turns++; const s = said.shift() ?? { text: "Done." }; return { text: s.text, toolCalls: s.call ? [s.call] : [], usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } }; } };
		let builds = 0;
		const build = async () => { builds++; return over.down() ? { ok: false, output: TIMED_OUT, command: "./gradlew compileTestJava -q" } : { ok: true, output: "", command: "./gradlew compileTestJava -q" }; };
		const loop = new HarnessLoop({
			runId: "r", sessionId: "s", log, model, workspaceRoot: root, writable: true, limits: { maxTurns: over.turns ?? 6 },
			workspaceObserver: createFsWorkspaceObserver(root),
			behavior: { ...defaultBehavior(), planReview: "off", control: resolveRunControl({ providerId: "test", modelId: "scripted", autonomy: "l1-scaffolded", autonomySource: "run" }) },
			tools: { specs: () => ["write_file", "read_file"].map((name) => ({ name, description: "", inputSchema: { type: "object", properties: {} } })), execute: async (name: string, input: unknown) => { const i = input as { path: string; content: string }; if (name === "read_file") return { ok: true, output: "class A {}" }; put(i.path, i.content); over.during?.(root); return { ok: true, output: `Overwrote ${i.path} (1 lines).` }; } },
			postEditCheck: build, ...(over.onContinue ? { onContinue: over.onContinue } : {}),
			verifier: { check: async () => { const b = await build(); return { ok: b.ok, detail: `${b.ok ? "passed" : "failed"}: x\n${b.output}` }; } },
		} as never);
		await loop.run("Change A.\n1. A has a field.\nDone means: `./gradlew test` passes.");
		const events = await log.read() as SessionEvent[];
		const state = project(events);
		return { events, turns, builds, state, next: nextMoveLine(state, toolInputsByCallId(state), "r"), notes: events.filter((e) => e.type === "steer.note") as Array<Extract<SessionEvent, { type: "steer.note" }>>, status: [...events].reverse().find((e) => e.type === "run.status") };
	} finally { rmSync(root, { recursive: true, force: true }); }
}

describe("a build tool that could not be downloaded", () => {
	it("is no red build: the user is asked, and the code is not blamed", async () => {
		const r = await run({ down: () => true });
		expect(r.status).toMatchObject({ status: "paused", reason: expect.stringContaining("download failed") });
		expect(r.events.filter((e) => e.type === "harness.check").every((e) => e.type === "harness.check" && e.ok === undefined && !!e.skipped)).toBe(true);
		expect(r.notes.some((n) => n.rule === "implementation.build")).toBe(false);
		expect(r.events.find((e) => e.type === "user.question")).toMatchObject({ questions: [{ question: expect.stringContaining("says nothing about the code") }] });
		expect(r.next).toMatch(/^Next: run `.*again; the download may work now/);
	});
	it("goes on when the user says so and the download works", async () => {
		let down = true;
		const r = await run({ down: () => down, onContinue: async () => { down = false; return true; } });
		expect(r.status?.type === "run.status" && r.status.reason).not.toMatch(/download/);
		expect(r.events.some((e) => e.type === "harness.check" && e.ok === true)).toBe(true);
		expect(r.next ?? "").not.toContain("download");
	});
});

describe("a build version that changes during the run", () => {
	it("changed by the user: their choice, never part of the model's edit, never taken back", async () => {
		const r = await run({ down: () => false, during: (root) => writeFileSync(path.join(root, WRAPPER), url("9.7.1")) });
		const own = r.events.filter((e) => e.type === "workspace.changed" && e.callId) as Array<Extract<SessionEvent, { type: "workspace.changed" }>>;
		expect(own.flatMap((e) => e.changes.map((c) => c.path))).not.toContain(WRAPPER);
		expect(r.events.find((e) => e.type === "workspace.changed" && !e.callId)).toMatchObject({ changes: [{ path: WRAPPER, kind: "modified" }] });
		expect(r.notes.find((n) => n.rule === "workspace.version-change")?.text).toMatch(/from 8\.14\.3 to 9\.7\.1 .*their choice and it stays/);
	});
	it("a download that fails for it asks the user and does not say to set it back", async () => {
		const r = await run({ down: () => true, during: (root) => writeFileSync(path.join(root, WRAPPER), url("9.7.1")) });
		const note = r.notes.find((n) => n.rule === "tool.unavailable")!;
		expect(note.text).toContain("changed from 8.14.3 to 9.7.1");
		expect(note.move).not.toContain("set the version back");
		expect(r.status).toMatchObject({ status: "paused" });
	});
});

describe("a plan's check that is not a command", () => {
	it("a call of a function, the head of a test, or a line the shell cannot read", () => {
		for (const c of ["paginate([...21 items...], 1, 10)", 'test("cuts a list into pages", ()', "new Slug().of('a b')", "echo 'open", "ls | | wc"]) expect([c, notCommand(c)]).toEqual([c, true]);
		for (const c of ["npm test", "node -e 'console.log(f(1))'", "java -cp target/classes com.x.Main --top=3 a.csv", "(cd web && npm test)", "f() { echo a; }; f", "A=1 python3 app.py", "test -f a.txt"]) expect([c, notCommand(c)]).toEqual([c, false]);
	});
});

describe("work that an earlier task already did", () => {
	const reqs = [{ id: "r1", text: "It returns the room with that name, upper and lower case alike, in the same form as in the list." }, { id: "r2", text: "For a name no room has, the answer is a 404." }, { id: "r3", text: "Add a test for both points." }];
	it("a test's name says which requirement it is for", () => {
		expect(testIsFor("returns404ForUnknownRoom", reqs[1]!, reqs)).toBe(true);
		expect(testIsFor("returns404ForUnknownRoom", reqs[0]!, reqs)).toBe(false);
		expect(testIsFor("listsRooms", reqs[1]!, reqs)).toBe(false);
	});
	it("the answers of the recorded run count, and so does the fixed one", () => {
		for (const s of [
			"The existing code already returns a 404 for unknown room names via the `RoomNotFoundException` and `RoomControllerAdvice` I added. All tests pass.",
			"The existing code already handles r2 — for a name no room has, the `RoomNotFoundException` is thrown and the `RoomControllerAdvice` returns a 404 status.",
			"DONE r2", "**DONE** `r2`", "DONE r1, r2",
		]) expect([s, saysInPlace(s, ["r2"])]).toEqual([s, true]);
		for (const s of ["DONE r1", "Let me check if r2 is already handled:", "It already returns a 404, but the body is not handled yet."]) expect([s, saysInPlace(s, ["r2"])]).toEqual([s, false]);
		expect([leavesNothing("Rooms answer 404 now."), leavesNothing("Shall I go on?"), leavesNothing("I still need to add the test.")]).toEqual([true, false, false]);
	});
});
