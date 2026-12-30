import { describe, expect, it } from "vitest";
import { inSkippedDir, skipsDir } from "../../src/tools/buildDirs";

const SKIP = new Set(["node_modules", ".git", "build", "out", "target"]);

describe("folders a build wrote are left out, packages of the same name are not", () => {
	it("at the top of a project and of a module", () => {
		expect(skipsDir(SKIP, "build", "/w", "/w")).toBe(true);
		expect(inSkippedDir(SKIP, "target/classes/A.class")).toBe(true);
		expect(inSkippedDir(SKIP, "core/build/A.class")).toBe(true);
	});
	it("not inside a source folder", () => {
		expect(skipsDir(SKIP, "build", "/w/src/main/java", "/w")).toBe(false);
		expect(inSkippedDir(SKIP, "src/main/java/build/Depends.java")).toBe(false);
	});
	it("goes by the project, not by where the project lies", () => {
		expect(skipsDir(SKIP, "build", "/home/src/w", "/home/src/w")).toBe(true);
	});
	it("never takes in what no source folder holds", () => {
		expect(inSkippedDir(SKIP, "src/node_modules/x/A.java")).toBe(true);
	});
});
