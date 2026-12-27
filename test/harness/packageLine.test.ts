/**
 * nemotron adv-tdd-r37 (2026-12-26): the model's whole-file write dropped `package com.threadestimator;` (the file had
 * it after its license comment). javac then reported the project's own classes (Config, ExcelReader) as missing, and
 * the hint pointed at an unrelated dependency class. The package is a project fact, so the harness restores it on the
 * write; the model's judgment is not needed.
 */
import { describe, expect, it } from "vitest";
import { packageFromPath, packageOf, restorePackageLine } from "../../src/languages/java/packageLine";

const LICENSE = "/*\n * Click nbfs://nbhost/SystemFileSystem/Templates/Licenses/license-default.txt to change this license\n */\n";
const MAIN = "src/main/java/com/threadestimator/ThreadEstimator.java";

describe("package line restored on a write", () => {
	it("reads the package of a file and of a path", () => {
		expect(packageOf(`${LICENSE}package com.threadestimator;\n\nclass A {}`)).toBe("com.threadestimator");
		expect(packageOf("class A {}")).toBeUndefined();
		expect(packageFromPath(MAIN)).toBe("com.threadestimator");
		expect(packageFromPath("src/test/java/com/x/YTest.java")).toBe("com.x");
		expect(packageFromPath("ThreadEstimator.java")).toBeUndefined();
	});

	it("puts the file's own package back after its license comment (r37: the write dropped it)", () => {
		const original = `${LICENSE}package com.threadestimator;\n\nimport java.util.*;\n\npublic class ThreadEstimator {}\n`;
		const written = `${LICENSE}import java.util.*;\n\npublic class ThreadEstimator {}\n`;
		const r = restorePackageLine(written, MAIN, original);
		expect(r.restored).toBe("com.threadestimator");
		expect(r.content).toBe(`${LICENSE}package com.threadestimator;\n\nimport java.util.*;\n\npublic class ThreadEstimator {}\n`);
	});

	it("with no original, the path gives the package", () => {
		const r = restorePackageLine("public class Config {}\n", "src/main/java/com/threadestimator/Config.java", undefined);
		expect(r.restored).toBe("com.threadestimator");
		expect(r.content).toBe("package com.threadestimator;\n\npublic class Config {}\n");
	});

	it("a file that had no package line before the run does not gain one from its path", () => {
		// The requirements test's protected file is `class ExcelReader {}` under src/main/java/x: restoring it must not add `package x;`.
		expect(restorePackageLine("class ExcelReader {}\n", "src/main/java/x/ExcelReader.java", "class ExcelReader {}\n")).toEqual({ content: "class ExcelReader {}\n" });
	});

	it("a write that already has a package line is left alone", () => {
		const text = `${LICENSE}package com.other;\n\nclass A {}\n`;
		expect(restorePackageLine(text, MAIN, `${LICENSE}package com.threadestimator;\n`)).toEqual({ content: text });
	});

	it("only Java files are touched, and a path with no package root gives nothing", () => {
		expect(restorePackageLine("hello\n", "notes/readme.txt", undefined)).toEqual({ content: "hello\n" });
		expect(restorePackageLine("class A {}\n", "ThreadEstimator.java", undefined)).toEqual({ content: "class A {}\n" });
	});
});
