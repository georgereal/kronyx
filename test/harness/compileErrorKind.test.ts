import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyCompileErrors, hasUnknownApiError, workspaceDeclarations } from "../../src/harness/tools/compileErrorKind";
import { webResearchUseless } from "../../src/harness/core/loop";

function project(files: Record<string, string>): string {
	const root = mkdtempSync(path.join(tmpdir(), "kronyx-cek-"));
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		writeFileSync(path.join(root, rel), text);
	}
	return root;
}
const ROOT = project({
	"src/main/java/com/threadestimator/ThreadEstimator.java": "package com.threadestimator;\npublic class ThreadEstimator { record Repo(String url) {} }",
	"src/main/java/com/threadestimator/CsvReader.java": "package com.threadestimator;\npublic class CsvReader {}",
});
const decl = workspaceDeclarations(ROOT);

// Verbatim shape of solar adv-v11 T22/T25 (javac via maven).
const OWN = [
	"[ERROR] /ws/src/main/java/com/threadestimator/ThreadEstimator.java:[119,47] cannot find symbol",
	"  symbol:   variable close",
	"  location: class com.threadestimator.ThreadEstimator",
	"[ERROR] /ws/src/main/java/com/threadestimator/ThreadEstimator.java:[124,17] cannot find symbol",
	"  symbol:   variable length",
	"  location: variable rest of type java.lang.String",
	"[ERROR] /ws/src/main/java/com/threadestimator/ThreadEstimator.java:[123,54] incompatible types: java.lang.String[] cannot be converted to java.lang.String",
	"[ERROR] /ws/src/main/java/com/threadestimator/ThreadEstimator.java:[125,34] array required, but java.lang.String found",
].join("\n");
// A real library gap (qwen 2m-r2 shape): an invented POI class and a missing member on a POI type.
const LIBRARY = [
	"[ERROR] /ws/src/main/java/com/threadestimator/ExcelReader.java:[76,45] cannot find symbol",
	"  symbol:   class XSSFWorkbookEventReader",
	"  location: class com.threadestimator.ExcelReader",
	"[ERROR] /ws/src/main/java/com/threadestimator/ExcelReader.java:[80,20] cannot find symbol",
	"  symbol:   method getStringValue()",
	"  location: variable cell of type org.apache.poi.ss.usermodel.Cell",
].join("\n");

describe("whose code a compile error is about", () => {
	it("reads solar adv-v11's errors as the model's own code, a platform type and language errors — no API gap", () => {
		expect(classifyCompileErrors(OWN, decl).map((e) => [e.kind, e.symbol ?? "", e.owner ?? ""])).toEqual([
			["own-code", "close", "com.threadestimator.ThreadEstimator"],
			["standard-api", "length", "java.lang.String"],
			["language", "", ""],
			["language", "", ""],
		]);
		expect(hasUnknownApiError(OWN, decl)).toBe(false);
		expect(webResearchUseless(OWN, decl)).toBe(true);
	});

	it("keeps a library gap a gap: an invented class and a missing member on a dependency type", () => {
		expect(classifyCompileErrors(LIBRARY, decl).map((e) => e.kind)).toEqual(["unknown-api", "unknown-api"]);
		expect(hasUnknownApiError(LIBRARY, decl)).toBe(true);
		expect(webResearchUseless(LIBRARY, decl)).toBe(false);
		// Mixed output: one library gap is enough to keep the lookup path open.
		expect(hasUnknownApiError(`${OWN}\n${LIBRARY}`, decl)).toBe(true);
	});

	it("classifies the common shapes of other languages", () => {
		const ts = [
			"src/a.ts(3,7): error TS2339: Property 'lenght' does not exist on type 'string'.",
			"src/a.ts(4,1): error TS2304: Cannot find name 'conut'.",
			"src/a.ts(5,1): error TS2307: Cannot find module 'left-pad' or its corresponding type declarations.",
			"src/a.ts(6,1): error TS2322: Type 'number' is not assignable to type 'string'.",
		].join("\n");
		expect(classifyCompileErrors(ts).map((e) => e.kind)).toEqual(["standard-api", "own-code", "unknown-api", "language"]);
		const py = "AttributeError: 'str' object has no attribute 'lenght'\nModuleNotFoundError: No module named 'requestz'";
		expect(classifyCompileErrors(py).map((e) => e.kind)).toEqual(["standard-api", "unknown-api"]);
	});

	it("without workspace knowledge, a member on an unknown class stays a gap (the old behaviour)", () => {
		const out = "[ERROR] A.java:[3,5] cannot find symbol\n  symbol:   method foo()\n  location: class Widget";
		expect(hasUnknownApiError(out)).toBe(true);
	});
});

describe("workspaceDeclarations after a write", () => {
	it("sees a type the run wrote a moment earlier when asked for a fresh scan", () => {
		const root = mkdtempSync(path.join(tmpdir(), "decl-fresh-"));
		writeFileSync(path.join(root, "Other.java"), "class Other {}\n");
		expect(workspaceDeclarations(root).types.has("RepoRow")).toBe(false); // primes the cache
		writeFileSync(path.join(root, "RepoRow.java"), "record RepoRow(String name) {}\n");
		expect(workspaceDeclarations(root, { fresh: true }).types.has("RepoRow")).toBe(true);
	});
});

// Verbatim shape of nemotron adv-v7-r1 seq 148: `org.apache.poi.xssf.usermodel.XSSFWorkbook(fis)` without `new`.
const MISSING_NEW = [
	"[ERROR] COMPILATION ERROR : ",
	"[ERROR] /ws/src/main/java/com/threadestimator/ThreadEstimator.java:[243,40] cannot find symbol",
	"  symbol:   class usermodel",
	"  location: package org.apache.poi.xssf",
	"[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile (default-compile) on project ThreadEstimator: Compilation failure",
	"[ERROR] /ws/src/main/java/com/threadestimator/ThreadEstimator.java:[243,40] cannot find symbol",
	"[ERROR]   symbol:   class usermodel",
	"[ERROR]   location: package org.apache.poi.xssf",
].join("\n");

describe("a qualified constructor call without `new` (nemotron adv-v7-r1)", () => {
	it("is a language slip with the explanation, not an unknown API", () => {
		const classified = classifyCompileErrors(MISSING_NEW, decl);
		expect(classified.length).toBeGreaterThan(0);
		expect(classified.every((e) => e.kind === "language")).toBe(true);
		expect(classified[0]!.hint).toContain("new org.apache.poi.xssf.usermodel.SomeClass(...)");
		expect(hasUnknownApiError(MISSING_NEW, decl)).toBe(false);
		expect(webResearchUseless(MISSING_NEW, decl)).toBe(true);
	});
	it("the failure digest line says what it means", async () => {
		const { failureDigest } = await import("../../src/context/ingest/failureDigest");
		expect(failureDigest(MISSING_NEW).lines[0]).toContain("is a package, not a class");
	});
	it("a real missing class in a package stays an unknown API", () => {
		const out = "[ERROR] /ws/src/main/java/A.java:[3,40] cannot find symbol\n  symbol:   class XSSFWorkbookEventReader\n  location: package org.apache.poi.xssf.eventusermodel";
		expect(classifyCompileErrors(out, decl)[0]!.kind).toBe("unknown-api");
		expect(classifyCompileErrors(out, decl)[0]!.hint).toBeUndefined();
	});
});
