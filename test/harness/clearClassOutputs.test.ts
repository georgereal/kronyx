import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearJvmClassOutputs } from "../../src/tools/staleBuild";

let root: string;
beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "kronyx-classes-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("clearJvmClassOutputs", () => {
	it("removes compiled output and leaves sources alone", () => {
		mkdirSync(path.join(root, "target/classes/com"), { recursive: true });
		mkdirSync(path.join(root, "target/test-classes"), { recursive: true });
		mkdirSync(path.join(root, "src/main/java"), { recursive: true });
		writeFileSync(path.join(root, "target/classes/com/A.class"), "x");
		writeFileSync(path.join(root, "src/main/java/A.java"), "class A {}");
		expect(clearJvmClassOutputs(root)).toEqual(["target/classes", "target/test-classes"]);
		expect(existsSync(path.join(root, "target/classes"))).toBe(false);
		expect(existsSync(path.join(root, "src/main/java/A.java"))).toBe(true);
	});

	it("does nothing when there is no output yet", () => {
		expect(clearJvmClassOutputs(root)).toEqual([]);
	});
});
