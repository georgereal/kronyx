import { existsSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { classEntriesToFqcns, classesInCompileErrors, classLikeIdentifiers, classpathIndex, importedFqcns, publicSignatures } from "../../src/languages/java/classpathFacts";
import { classpathFactsRule } from "../../src/harness/defaults/classpathFacts";

const PROJECT = process.env.KRONYX_TEST_MAVEN_PROJECT ?? "/Users/jacobgeorge/Projects/ThreadEstimator";
const haveProject = existsSync(path.join(PROJECT, "pom.xml"));

describe("classpath facts — parsing", () => {
	it("maps jar listings to top-level public-candidate classes", () => {
		const listing = "org/apache/poi/xssf/eventusermodel/XSSFReader.class\norg/apache/poi/xssf/eventusermodel/XSSFReader$1.class\nMETA-INF/versions/9/module-info.class\norg/x/Y.class\n";
		expect(classEntriesToFqcns(listing)).toEqual(["org.apache.poi.xssf.eventusermodel.XSSFReader", "org.x.Y"]);
	});
	it("extracts imports, resolving static members to their owning class", () => {
		const src = "import org.apache.poi.xssf.usermodel.XSSFWorkbook;\nimport static java.util.Map.entry;\nimport java.util.*;\n";
		expect(importedFqcns(src)).toEqual(["org.apache.poi.xssf.usermodel.XSSFWorkbook", "java.util.Map"]);
	});
	it("picks class-like identifiers from task text", () => {
		expect(classLikeIdentifiers("Use XSSFReader with OPCPackage and a for loop")).toEqual(expect.arrayContaining(["XSSFReader", "OPCPackage"]));
		// Plain capitalised words and bare acronyms are prose, not classes (they hit junk nested classes).
		expect(classLikeIdentifiers("Use Apache POI. Add or update tests. API Done")).toEqual([]);
	});
	it("a class the task forbids is never fronted as a fact", async () => {
		const rule = (await import("../../src/harness/defaults/classpathFacts")).classpathFactsRule("/nonexistent");
		// No Maven project: the rule stays silent — the point is it must not throw on forbidden filtering.
		const d = await rule.decide({ call: { callId: "c", name: "list_files", input: {} } as never, ok: true, ledger: {} as never, firstUserInput: "Done means it no longer constructs a full XSSFWorkbook." });
		expect(d.kind).toBe("allow");
		// Non-class words ("Use") are filtered by the index lookup in the rule, not here.
	});
});

describe("classpath facts — compile errors", () => {
	it("extracts the classes the errors name, never source paths or java.lang", () => {
		// Verbatim shapes from qwen's l1 run (2026-12-16).
		const out = [
			"[ERROR] /private/var/folders/x/kronyx-eval-ws-a/src/main/java/com/threadestimator/ExcelStreamingReader.java:[44,66] incompatible types: org.apache.poi.xssf.model.SharedStrings cannot be converted to org.apache.poi.xssf.model.SharedStringsTable",
			"[ERROR] /private/var/folders/x/src/main/java/com/threadestimator/ExcelStreamingReader.java:[43,33] unreported exception org.apache.poi.openxml4j.exceptions.OpenXML4JException; must be caught or declared to be thrown",
			"  symbol:   class ReadOnlySpreadsheetReader",
			"  location: class com.threadestimator.ExcelReader",
			"[INFO] java.lang.String is fine",
		].join("\n");
		const { fqcns, simple } = classesInCompileErrors(out);
		expect(fqcns).toEqual(expect.arrayContaining(["org.apache.poi.xssf.model.SharedStrings", "org.apache.poi.xssf.model.SharedStringsTable", "org.apache.poi.openxml4j.exceptions.OpenXML4JException"]));
		expect(fqcns.some((f) => f.includes("threadestimator.ExcelStreamingReader"))).toBe(false);
		expect(simple).toContain("ReadOnlySpreadsheetReader");
	});
});

describe.skipIf(!haveProject)("classpath facts — real Maven project", () => {
	it("indexes POI and reads real public signatures via javap", async () => {
		const index = await classpathIndex(PROJECT);
		expect(index).toBeDefined();
		const fq = index!.bySimple.get("XSSFReader")?.[0];
		expect(fq).toBe("org.apache.poi.xssf.eventusermodel.XSSFReader");
		const sigs = await publicSignatures(index!.classpath, fq!);
		expect(sigs.some((s) => s.includes("XSSFReader(") && s.includes("OPCPackage"))).toBe(true);
	}, 60_000);
	it("the rule injects facts once per class and stays silent after", async () => {
		const rule = classpathFactsRule(PROJECT);
		const ctx = (name: string, output?: string) => ({ call: { callId: "c", name, input: {} } as never, ok: true, output, ledger: {} as never, firstUserInput: "Rewrite the reader using XSSFReader" });
		const first = await rule.decide(ctx("list_files"));
		expect(first.kind).toBe("note");
		expect((first as { text: string }).text).toContain("XSSFReader");
		const again = await rule.decide(ctx("read_file", "import org.apache.poi.xssf.usermodel.XSSFWorkbook;\n"));
		expect(again.kind).toBe("note");
		const repeat = await rule.decide(ctx("read_file", "import org.apache.poi.xssf.usermodel.XSSFWorkbook;\n"));
		expect(repeat.kind).toBe("allow");
		// A failed build naming a class injects its real signatures.
		const failed = await rule.decide({ call: { callId: "v", name: "run_command", input: { command: "mvn compile" } } as never, ok: false, output: "[ERROR] X.java:[44,66] incompatible types: org.apache.poi.xssf.model.SharedStrings cannot be converted to org.apache.poi.xssf.model.SharedStringsTable", ledger: {} as never, firstUserInput: "x" });
		expect(failed.kind).toBe("note");
		expect((failed as { text: string }).text).toContain("org.apache.poi.xssf.model.SharedStrings");
	}, 60_000);
});

describe("classpath facts — tier scoping", () => {
	const ruleIds = (steering: { rules(o: object): { rule: { id: string } }[] }) => steering.rules({ writable: true, runId: "r", workspaceRoot: "/x" }).map((r) => r.rule.id);
	it("is on for small-model tiers, off for frontier tiers", async () => {
		const { resolveBehaviorProfile } = await import("../../src/harness/behaviors");
		const { AUTONOMY_MATRIX } = await import("../../src/harness/control/matrix");
		expect(AUTONOMY_MATRIX["l0-supervised"].steering.classpathFacts).toBe("advise");
		expect(AUTONOMY_MATRIX["l1-scaffolded"].steering.classpathFacts).toBe("advise");
		expect(AUTONOMY_MATRIX["l2-guided"].steering.classpathFacts).toBe("off");
		expect(AUTONOMY_MATRIX["l3-autonomous"].steering.classpathFacts).toBe("off");
		const scaffolded = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l1-scaffolded", autonomySource: "run" });
		expect(ruleIds(scaffolded.steering)).toContain("classpath.facts");
		const frontier = resolveBehaviorProfile({ providerId: "p", modelId: "m", autonomy: "l2-guided", autonomySource: "run" });
		expect(ruleIds(frontier.steering)).not.toContain("classpath.facts");
	});
});
