import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectProjectCompileCommand } from "../../src/harness/tools/projectTest";

let root: string;
beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "kronyx-compile-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("detectProjectCompileCommand", () => {
	it("compiles test sources too, so a broken test file fails the post-edit check", () => {
		writeFileSync(path.join(root, "pom.xml"), "<project/>");
		expect(detectProjectCompileCommand(root)).toBe("mvn -q test-compile");
	});
	it("compiles main and test sources under Gradle", () => {
		writeFileSync(path.join(root, "build.gradle"), "");
		expect(detectProjectCompileCommand(root)).toBe("gradle compileJava compileTestJava -q");
	});
	it("is undefined outside the JVM build tools", () => {
		expect(detectProjectCompileCommand(root)).toBeUndefined();
	});
});
