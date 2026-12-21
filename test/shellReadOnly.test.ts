import { describe, expect, it } from "vitest";
import { isLikelyReconnaissanceCommand, isReadOnlyCommand } from "../src/harness/tools/shellReadOnly";

describe("isReadOnlyCommand", () => {
	it("accepts plain read commands and read pipelines", () => {
		for (const cmd of [
			"cat package.json",
			"sed -n '1,40p' src/tools/mcpTools.ts",
			"grep -rn fetch src --include='*.ts'",
			"rg -l toolSet src",
			"find src -name '*.ts' | head -20",
			"ls -la src/tools/ && wc -l src/tools/*.ts",
			"head -50 README.md && tail -5 README.md",
			"jq '.dependencies' package.json",
			"cd src && ls",
			"FOO=bar grep x f.txt",
		])
			expect(isReadOnlyCommand(cmd), cmd).toBe(true);
	});

	it("accepts read-only git subcommands", () => {
		for (const cmd of ["git status", "git log --oneline -10", "git diff HEAD~1", "git ls-files", "git config --get user.name", "git show main:file.ts"])
			expect(isReadOnlyCommand(cmd), cmd).toBe(true);
	});

	it("rejects writes, mutating flags, and execution", () => {
		for (const cmd of [
			"echo hi > f.txt",
			"cat a.txt >> b.txt",
			"sed -i 's/x/y/' f.ts",
			"find . -name '*.tmp' -delete",
			"find . -exec rm {} +",
			"jq -i '.a=1' f.json",
			"git commit -m x",
			"git config user.name bob",
			"git checkout main",
			"npm test",
			"node script.js",
			"python -c 'print(1)'",
			"rm -rf dist",
			"curl https://x.com",
			"xargs rm",
			"make build",
		])
			expect(isReadOnlyCommand(cmd), cmd).toBe(false);
	});

	it("rejects command substitution and mixed read+write chains", () => {
		expect(isReadOnlyCommand("cat $(cat f.txt)")).toBe(false);
		expect(isReadOnlyCommand("cat `ls`")).toBe(false);
		expect(isReadOnlyCommand("ls && rm -rf x")).toBe(false);
		expect(isReadOnlyCommand("cat f.txt; touch g.txt")).toBe(false);
	});

	it("allows stderr redirects but not file writes", () => {
		expect(isReadOnlyCommand("cat f.txt 2>/dev/null")).toBe(true);
		expect(isReadOnlyCommand("grep x f.txt 2>&1 | head")).toBe(true);
		expect(isReadOnlyCommand("cat f.txt > out.txt")).toBe(false);
		expect(isReadOnlyCommand("cat f.txt 2> err.txt")).toBe(false);
	});

	it("rejects empty and unknown commands", () => {
		expect(isReadOnlyCommand("")).toBe(false);
		expect(isReadOnlyCommand("   ")).toBe(false);
		expect(isReadOnlyCommand("some_random_binary --flag")).toBe(false);
	});

	it("does not split on separators inside quotes (a grep alternation is one pattern, not a pipe)", () => {
		expect(isReadOnlyCommand('grep -rn "Config later\\|ConfigLater\\|later" src/main/java src/test/java | head -40')).toBe(true);
		expect(isReadOnlyCommand("grep -rn 'a;b' src/")).toBe(true);
		expect(isReadOnlyCommand('echo "x && rm -rf build" && ls')).toBe(true);
	});

	it("still splits real separators outside quotes, so a write after a quoted read is still a write", () => {
		expect(isReadOnlyCommand('grep -rn "later" src/ && rm -rf build')).toBe(false);
		expect(isReadOnlyCommand('grep -rn "later" src/; touch out.txt')).toBe(false);
	});

	it("accepts awk comparisons and printf in single quotes, but still rejects awk that writes or runs a command", () => {
		expect(isReadOnlyCommand("cd /x && awk 'NR>=111 && NR<=165 {printf \"%3d| %s\\n\", NR, $0}' src/A.java")).toBe(true);
		expect(isReadOnlyCommand("awk 'NR<=165 {print NR}' src/A.java")).toBe(true);
		expect(isReadOnlyCommand("awk '{print > \"out.txt\"}' src/A.java")).toBe(false);
		expect(isReadOnlyCommand("awk '{system(\"rm -rf x\")}' src/A.java")).toBe(false);
		expect(isReadOnlyCommand("awk '{print | \"sh\"}' src/A.java")).toBe(false);
		expect(isReadOnlyCommand("echo \"$(rm -rf x)\"")).toBe(false);
		expect(isReadOnlyCommand("grep -n '$(x)' src/A.java")).toBe(true);
	});
});


	it("treats javap API inspection as read-only reconnaissance", () => {
		expect(isReadOnlyCommand("javap -classpath ~/.m2/x.jar org.example.Foo | head")).toBe(true);
		expect(isLikelyReconnaissanceCommand("cd repo && javap -classpath ~/.m2/x.jar org.example.Foo")).toBe(true);
		expect(isLikelyReconnaissanceCommand('cd repo && POI=$(find ~/.m2 -name "poi-ooxml-5.2.5.jar" | head -1) && javap -cp "$POI" org.apache.poi.xssf.eventusermodel.XSSFSheetXMLHandler | grep process')).toBe(true);
	});

describe("isLikelyReconnaissanceCommand", () => {
	it("recognizes shell control-flow read loops that the strict classifier cannot prove", () => {
		expect(isLikelyReconnaissanceCommand('cd repo && for f in Config ThreadEstimator; do echo "===== $f ====="; cat -n "src/$f.java"; done')).toBe(true);
		expect(isLikelyReconnaissanceCommand('for d in backups/*/; do echo "--- $d"; ls -a "$d"; done')).toBe(true);
		expect(isLikelyReconnaissanceCommand('cd repo && echo "=== git log ===" && git log --all --oneline | head -20')).toBe(true);
	});

	it("does not mistake verification, runtimes, or mutating scavenging for reconnaissance", () => {
		expect(isLikelyReconnaissanceCommand("mvn test 2>&1 | tail -40")).toBe(false);
		expect(isLikelyReconnaissanceCommand("npm test")).toBe(false);
		expect(isLikelyReconnaissanceCommand("node scripts/verify.js | grep ok")).toBe(false);
		expect(isLikelyReconnaissanceCommand("mkdir -p _ref && cp backup.java _ref/")).toBe(false);
		expect(isLikelyReconnaissanceCommand("cat src/A.java > out.txt")).toBe(false);
	});
});
