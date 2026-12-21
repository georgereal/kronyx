import { describe, expect, it } from "vitest";
import { acceptanceProblem, mavenProseWords, repairAcceptanceCommand } from "../../src/harness/core/taskLedger";
import { sameNameFiles } from "../../src/harness/tools/pathFacts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

describe("acceptance prose", () => {
	it("flags English words after a Maven command and repairs to the command alone", () => {
		expect(mavenProseWords("mvn -q compile succeeds")).toEqual(["succeeds"]);
		expect(acceptanceProblem("mvn -q compile succeeds")).toContain("succeeds");
		expect(repairAcceptanceCommand("mvn -q compile succeeds")).toBe("mvn compile");
	});
	it("leaves real Maven invocations alone", () => {
		expect(mavenProseWords("mvn -q test")).toEqual([]);
		expect(mavenProseWords("mvn -pl core -Dtest=CsvTest test")).toEqual([]);
		expect(mavenProseWords("mvn clean verify org.jacoco:jacoco-maven-plugin:report")).toEqual([]);
		expect(acceptanceProblem("mvn test")).toBeUndefined();
	});
});

describe("not-found reply hint", () => {
	it("names the existing path of a same-named file", () => {
		const root = mkdtempSync(path.join(tmpdir(), "nf-"));
		mkdirSync(path.join(root, "src/main/java"), { recursive: true });
		writeFileSync(path.join(root, "repos.csv"), "x");
		mkdirSync(path.join(root, "target"));
		writeFileSync(path.join(root, "target/repos.csv"), "y");
		expect(sameNameFiles(root, "repos.csv")).toEqual(["repos.csv"]);
		expect(sameNameFiles(root, "missing.csv")).toEqual([]);
	});
});
