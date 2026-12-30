/** What the harness learns from a project before the first turn, and the parts of it that are asked of the build tool, for
 *  every ecosystem alike. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECTS, projectWorkspace } from "../../eval/projects";
import { programErrorAt } from "../../src/context/adapters/harnessProjection";
import { gatherInitialFacts } from "../../src/harness/tools/initialFacts";
import { failingProjectFile } from "../../src/harness/tools/failingFile";
import { compiledByProject, runWithInput } from "../../src/harness/tools/projectTest";
import { workspaceFiles } from "../../src/harness/tools/pathResolve";
import { entryFile, languageNamedIn, programName, programNameIn, projectFacts, runProgramCommand } from "../../src/languages";
import { classpathIndex } from "../../src/languages/java/classpathFacts";
import { gradleBuild } from "../../src/languages/java/gradle";
import { recordTest } from "../../src/languages/java/testRecord";

const project = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "project-"));
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
		writeFileSync(path.join(root, f), text);
	}
	return root;
};
const MAIN = "package app;\npublic class Main {\n    public static void main(String[] args) { System.out.println(args.length); }\n}\n";
const run = (root: string) => runProgramCommand(root, workspaceFiles(root));

describe("Gradle", () => {
	const build = `plugins {
    id 'application'
    id 'com.github.ben-manes.versions' version '0.51.0'
}
dependencies {
    // implementation 'left:out:1'
    implementation 'com.google.code.gson:gson:2.10.1'
    testImplementation('org.junit.jupiter:junit-jupiter:5.10.3')
}
java { sourceCompatibility = JavaVersion.VERSION_17 }
application { mainClass = 'app.Main' }
`;
	it("says what the build file says, and starts the program without Gradle's own output", () => {
		const root = project({ "build.gradle": build, "settings.gradle": "rootProject.name = 'rows'\n", gradlew: "", "src/main/java/app/Main.java": MAIN });
		const facts = projectFacts(root, workspaceFiles(root))!;
		expect(facts.text).toContain("Gradle project (./gradlew wrapper present). Java 17.");
		expect(facts.text).toContain("com.google.code.gson:gson:2.10.1 (implementation)");
		expect(facts.text).not.toContain("left:out");
		expect(facts.command).toBe("./gradlew test");
		expect(run(root)).toBe('./gradlew -q installDist && java -cp "build/install/rows/lib/*" app.Main');
	});
	it("reads the Kotlin form, and gives no run command it cannot be sure of", () => {
		const kts = { "build.gradle.kts": 'plugins {\n    java\n    id("org.springframework.boot") version "3.3.3"\n}\njava { toolchain { languageVersion.set(JavaLanguageVersion.of(21)) } }\ndependencies {\n    implementation("a.b:c:1.0")\n}\n', "src/main/java/app/Main.java": MAIN };
		const root = project(kts);
		expect(gradleBuild(root)).toMatchObject({ level: "21", plugins: ["org.springframework.boot 3.3.3", "java"], deps: [{ name: "a.b:c:1.0", scope: "implementation" }] });
		expect(run(root)).toBeUndefined();
		expect(run(project({ ...kts, "build.gradle.kts": "plugins {\n    java\n}\n" }))).toBe('gradle -q classes && java -cp "build/classes/java/main:build/resources/main" app.Main');
	});
	it("keeps the harness's own inputs in the build folder of the tool", () => {
		const gradle = project({ "build.gradle": "" });
		expect(runWithInput(gradle, "gradle -q classes && java -cp x app.Main", "a.csv", ["h", "1"])).toEqual({ input: "build/a.csv", command: "gradle -q classes && printf '%s\\n' 'h' '1' > build/a.csv && java -cp x app.Main build/a.csv" });
		const python = project({ "main.py": "" });
		const made = runWithInput(python, "cat", "a.csv", ["h", "1"]);
		expect(spawnSync("bash", ["-c", made.command], { cwd: python, encoding: "utf8" }).stdout).toBe("h\n1\n");
	});

	it.runIf(existsSync(path.join(process.env.HOME ?? "", ".gradle/wrapper/dists")))("starts, knows its libraries, and runs one test again", async () => {
		const root = projectWorkspace(PROJECTS.find((p) => p.id === "java-gradle")!);
		// A test that starts the program and is wrong about what it prints.
		writeFileSync(path.join(root, "src/test/java/com/example/alerts/StartTest.java"), `package com.example.alerts;
import static org.junit.jupiter.api.Assertions.*;
import org.junit.jupiter.api.Test;
class StartTest {
    @Test void starts() throws Exception {
        Process p = new ProcessBuilder(System.getProperty("java.home") + "/bin/java", "-cp", "build/classes/java/main", "com.example.alerts.Main", "none.csv").redirectErrorStream(true).start();
        String out = new String(p.getInputStream().readAllBytes());
        assertEquals("nothing like it", out);
    }
}
`);
		const sh = (c: string) => spawnSync("bash", ["-c", `${c} 2>&1`], { cwd: root, encoding: "utf8" });
		expect(sh(`${run(root)!.replace("installDist", "--offline installDist")} none.csv`).stdout).toMatch(/none\.csv/);
		const index = await classpathIndex(root);
		expect(index?.bySimple.get("Gson")).toEqual(["com.google.gson.Gson"]);
		expect(index?.bySimple.has("ParameterizedTest")).toBe(true);
		const again = await recordTest("./gradlew test", "com.example.alerts.Main", { cls: "StartTest", name: "starts" });
		expect(again?.command).toContain("./gradlew test --tests '*StartTest.starts'");
		sh(again!.command);
		const started = again!.read();
		expect(started[0]).toMatchObject({ args: ["none.csv"] });
		expect(started[0]!.stdout + started[0]!.stderr).toContain("none.csv");
	}, 120_000);
});

describe("a server", () => {
	it("is never started by a check", () => {
		const pom = (dep: string) => `<project><properties><java.version>17</java.version></properties><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.3</version></parent><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>${dep}</artifactId></dependency></dependencies></project>`;
		const app = { "src/main/java/app/Main.java": "package app;\npublic class Main { public static void main(String[] args) { SpringApplication.run(Main.class, args); } }\n" };
		const web = project({ "pom.xml": pom("spring-boot-starter-web"), ...app });
		expect(run(web)).toBeUndefined();
		expect(entryFile(web, workspaceFiles(web))).toBe("src/main/java/app/Main.java");
		const said = projectFacts(web, workspaceFiles(web))!.text;
		expect(said).toContain("Java release 17");
		expect(said).toContain("Parent: org.springframework.boot:spring-boot-starter-parent:3.3.3");
		expect(said).toContain("The program is a server");
		// A Spring program without the web library runs and ends.
		expect(run(project({ "pom.xml": pom("spring-boot-starter"), ...app }))).toContain("app.Main");
	});
	it("in Python and Node", () => {
		expect(run(project({ "requirements.txt": "flask\n", "app.py": 'if __name__ == "__main__":\n    app.run(port=1)\n' }))).toBeUndefined();
		expect(run(project({ "package.json": '{"scripts":{"start":"node server.js"}}', "server.js": "http.createServer(f).listen(3000);\n" }))).toBeUndefined();
		expect(run(project({ "requirements.txt": "", "app.py": 'if __name__ == "__main__":\n    main()\n' }))).toBe("python3 app.py");
	});
});

describe("facts for Python and Node", () => {
	it("name the program, its tests and how to run both", () => {
		const root = project({ "requirements.txt": "requests==2.31\n", "rows/__init__.py": "", "rows/cli.py": 'import sys\nDEFAULT = "in.csv"\n\ndef main():\n    pass\n\nif __name__ == "__main__":\n    main()\n', "in.csv": "a,b\n1,2\n", "tests/test_cli.py": "import unittest\n\nclass CliTest(unittest.TestCase):\n    def test_runs(self):\n        pass\n" });
		const facts = gatherInitialFacts({ root, request: "Add a --top option" })!;
		expect(facts.text).toContain("Run the program with its dependencies: `python3 -m rows.cli <args>`");
		expect(facts.text).toContain("With no arguments the program reads `in.csv` (cli.py line 2)");
		expect(facts.text).toContain("tests/test_cli.py (class CliTest): tests test_runs");
		expect(facts.baselineCommand).toBe("python3 -m unittest discover -s tests");
		expect(facts.files.map((f) => f.path)).toEqual(expect.arrayContaining(["rows/cli.py", "tests/test_cli.py", "requirements.txt"]));
		expect(programName(root, workspaceFiles(root))).toBe("rows.cli");
	});
	it("show the plan example in the project's own terms", () => {
		const root = project({ "package.json": '{"scripts":{"test":"node --test"}}', "src/cli.js": "console.log(process.argv);\n" });
		const facts = gatherInitialFacts({ root, request: "x" })!;
		expect(facts.checkExample).toContain('"command":"node src/cli.js <input>"');
		expect(facts.checkExample).toContain('"file":"src/cli.test.js"');
		expect(facts.checkExample).toContain('"command":"npm test"');
	});
});

describe("shared questions", () => {
	it("find the place of an error in the project's own code", () => {
		expect(programErrorAt('Exception in thread "main" java.lang.NumberFormatException: x\n\tat java.base/java.lang.Long.parseLong(Long.java:1)\n\tat com.x.Rows.size(Rows.java:12)\n\tat com.x.Main.main(Main.java:3)\n')).toBe("Rows.java line 12 (in Rows.size)");
		expect(programErrorAt('Traceback (most recent call last):\n  File "/w/cli.py", line 9, in <module>\n    main()\n  File "/w/rows.py", line 4, in size\n    int(x)\n  File "/usr/lib/python3.13/json/decoder.py", line 1, in decode\n    x\nValueError: bad\n')).toBe("rows.py line 4 (in size)");
		expect(programErrorAt("TypeError: x is not a function\n    at size (/w/src/rows.js:7:3)\n    at Object.<anonymous> (/w/src/cli.js:2:1)\n    at node:internal/main:1:1\n")).toBe("rows.js line 7 (in size)");
	});
	it("name the project's file, not the library's", () => {
		expect(failingProjectFile("  File \"/usr/lib/python3.13/unittest/case.py\", line 1\n  File \"tests/test_rows.py\", line 3")).toBe("tests/test_rows.py");
		expect(failingProjectFile("    at node_modules/chai/lib/a.js:1:1\n    at src/rows.ts:3:1")).toBe("src/rows.ts");
	});
	it("know a program in a command, the compiler's files, and a text's language", () => {
		expect(programNameIn("python3 rows/cli.py a.csv")).toBe("rows/cli.py");
		expect(programNameIn("node src/cli.js a.csv")).toBe("src/cli.js");
		const root = project({ "pom.xml": "<project/>" });
		expect([compiledByProject(root, "a/B.java"), compiledByProject(root, "x.py")]).toEqual([true, false]);
		expect(["Use Java streams", "`mvn test` fails", "error in rows.py", "npm ERR! missing script", "write JavaScript"].map((t) => languageNamedIn(t))).toEqual(["java", "java", "python", "node", undefined]);
	});
});
