import { describe, expect, it } from "vitest";
import type { ToolCall } from "../../src/harness/core/contracts";
import { callerBrokenRules } from "../../src/harness/defaults/callerBroken";
import { builtinRules, type RegisteredRule } from "../../src/harness/defaults/steering";

const call = (name: string, input: unknown): ToolCall => ({ callId: `${name}-1`, name, input });
const readFile = (path: string) => call("read_file", { path });
const write = (name: string, path: string) => call(name, { path });
const verify = (command = "mvn test") => call("run_command", { command });

const FOO_JAVA = [
	"   1| package com.app;",
	"   2| public class Foo {",
	"   3|     private int x;",
	"   4|     public Foo(String path) { this.x = 1; }",
	"   5|     public int read() { return x; }",
	"   6|     private void helper() {}",
	"   7| }",
].join("\n");

const JAVAC_BREAK = [
	"[INFO] BUILD FAILURE",
	"Main.java:[25,39] constructor Foo in class com.app.Foo cannot be applied to given types;",
	"  required: java.lang.String",
	"  found:    java.lang.String,int",
].join("\n");

type Ctx = { call: ToolCall; ok: boolean; output?: string };

async function decideAll(rules: RegisteredRule[], ctx: Ctx) {
	const results = [];
	for (const r of rules.filter((r) => r.point === "afterTool")) {
		results.push(await (r.rule as { decide: (c: unknown) => Promise<{ kind: string; text?: string }> }).decide(ctx));
	}
	return results;
}

const noteOf = async (rules: RegisteredRule[], ctx: Ctx) => (await decideAll(rules, ctx)).find((d) => d.kind === "note" && (d.text ?? "").length > 0);

describe("implementation.caller-broken", () => {
	it("emits the caller-broken note with original public declarations on a javac signature break", async () => {
		const rules = callerBrokenRules();
		await decideAll(rules, { call: readFile("src/main/java/com/app/Foo.java"), ok: true, output: FOO_JAVA });
		await decideAll(rules, { call: write("edit_file", "src/main/java/com/app/Foo.java"), ok: true, output: "ok" });
		const note = await noteOf(rules, { call: verify(), ok: false, output: JAVAC_BREAK });
		expect(note?.text).toContain("src/main/java/com/app/Foo.java");
		expect(note?.text).toContain("Main.java");
		expect(note?.text).toContain("give the code its old form back");
		expect(note?.text).toContain("public Foo(String path)");
		expect(note?.text).toContain("public int read()");
		expect(note?.text).not.toContain("   4|");
	});

	it("stays silent when the error is only in a file the run wrote", async () => {
		const rules = callerBrokenRules();
		await decideAll(rules, { call: readFile("src/main/java/com/app/Foo.java"), ok: true, output: FOO_JAVA });
		await decideAll(rules, { call: write("edit_file", "src/main/java/com/app/Foo.java"), ok: true, output: "ok" });
		const breakInWritten = JAVAC_BREAK.replace("Main.java", "Foo.java");
		expect(await noteOf(rules, { call: verify(), ok: false, output: breakInWritten })).toBeUndefined();
	});

	it("stays silent when the run never wrote a pre-existing production file", async () => {
		const rules = callerBrokenRules();
		// Only a brand-new file was created — nothing pre-existing was modified.
		await decideAll(rules, { call: write("write_file", "src/main/java/com/app/New.java"), ok: true, output: "Created src/main/java/com/app/New.java" });
		expect(await noteOf(rules, { call: verify(), ok: false, output: JAVAC_BREAK })).toBeUndefined();
	});

	it("fires on a tsc signature break and dedupes + caps at 3 notes", async () => {
		const rules = callerBrokenRules();
		await decideAll(rules, { call: readFile("src/api.ts"), ok: true, output: "  1| export function fetchData(url: string): number { return 1; }" });
		await decideAll(rules, { call: write("edit_file", "src/api.ts"), ok: true, output: "ok" });
		const tsc = (file: string) => `${file}(10,5): error TS2554: Expected 1 arguments, but got 2.`;
		expect((await noteOf(rules, { call: verify("npm test"), ok: false, output: tsc("src/a.ts") }))?.text).toContain("export function fetchData");
		// Same (caller, edited) pair — deduped.
		expect(await noteOf(rules, { call: verify("npm test"), ok: false, output: tsc("src/a.ts") })).toBeUndefined();
		// Distinct callers fire up to the cap.
		expect(await noteOf(rules, { call: verify("npm test"), ok: false, output: tsc("src/b.ts") })).toBeTruthy();
		expect(await noteOf(rules, { call: verify("npm test"), ok: false, output: tsc("src/c.ts") })).toBeTruthy();
		expect(await noteOf(rules, { call: verify("npm test"), ok: false, output: tsc("src/d.ts") })).toBeUndefined();
	});

	it("ignores non-signature errors and non-verification commands", async () => {
		const rules = callerBrokenRules();
		await decideAll(rules, { call: readFile("src/main/java/com/app/Foo.java"), ok: true, output: FOO_JAVA });
		await decideAll(rules, { call: write("edit_file", "src/main/java/com/app/Foo.java"), ok: true, output: "ok" });
		expect(await noteOf(rules, { call: verify(), ok: false, output: "Main.java:[25,39] cannot find symbol\n  symbol: variable y" })).toBeUndefined();
		expect(await noteOf(rules, { call: call("run_command", { command: "ls -la" }), ok: false, output: JAVAC_BREAK })).toBeUndefined();
	});

	it("is registered in builtinRules so every profile inherits it", () => {
		const ids = builtinRules().map((r) => r.rule.id);
		expect(ids).toContain("implementation.caller-broken");
	});
});
