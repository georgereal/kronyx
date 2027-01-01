/** Libraries a project does not have: what each registry says (recorded shapes, no network), and how the project adds one. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parsePlanText, planTextRequest } from "../../src/harness/planning/planText";
import { java } from "../../src/languages/java";
import { node } from "../../src/languages/node";
import { python } from "../../src/languages/python";
import { isRelease, namedVersion, PACKAGE_NAME, type Get } from "../../src/languages/engine/packages";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const project = (files: Record<string, string>) => { const root = mkdtempSync(path.join(tmpdir(), "packages-")); roots.push(root); for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); } return root; };
const asked: string[] = [];
const get: Get = async (url) => {
	asked.push(url);
	const said: Record<string, string> = {
		"https://registry.npmjs.org/chart.js/latest": '{"name":"chart.js","version":"4.5.1","description":"Simple HTML5 charts using the canvas element.","engines":{"pnpm":">=8"}}',
		"https://registry.npmjs.org/@acme%2Fnew/latest": '{"name":"@acme/new","version":"9.0.0","engines":{"node":">=99"}}',
		"https://registry.npmjs.org/-/v1/search?text=chartz&size=3": '{"objects":[{"package":{"name":"chart.js"}},{"package":{"name":"chartist"}}]}',
		"https://pypi.org/pypi/pdf-kit/json": '{"info":{"name":"PDF_Kit","version":"2.1.0","summary":"Writes PDF files","requires_python":">=3.9"}}',
		"https://repo1.maven.org/maven2/org/apache/poi/poi-ooxml/maven-metadata.xml": "<metadata><versioning><release>5.5.0-beta1</release><versions><version>5.2.3</version><version>5.10.0</version><version>5.4.1</version><version>5.11.0-beta1</version></versions></versioning></metadata>",
		"https://repo1.maven.org/maven2/com/x/big/maven-metadata.xml": "<metadata><versioning><versions><version>1.9.0</version><version>1.10.0</version><version>2.0.0-RC1</version></versions></versioning></metadata>",
	};
	if (url.includes("/down")) return undefined;
	return said[url] ? { status: 200, text: said[url] } : { status: 404, text: '{"error":"Not found"}' };
};

describe("npm", () => {
	const p = node.packages!;
	const root = project({ "package.json": '{"dependencies":{"left":"1"},"devDependencies":{"right":"2"}}' });
	it("knows what the project has, and what comes with Node", () => {
		expect([p.declared(root, "left"), p.declared(root, "right"), p.declared(root, "chart.js")]).toEqual([true, true, false]);
		expect([p.builtIn("fs"), p.builtIn("node:test"), p.builtIn("chart.js")]).toEqual([true, true, false]);
	});
	it("gives the version, what it is, and a Node that is too old for it", async () => {
		expect(await p.lookup(root, "chart.js", get)).toEqual({ name: "chart.js", version: "4.5.1", about: "Simple HTML5 charts using the canvas element." });
		expect(await p.lookup(root, "@acme/new", get)).toMatchObject({ needs: expect.stringContaining("Node >=99; this machine has v") });
	});
	it("gives names like one that does not exist, and nothing when it does not answer", async () => {
		expect(await p.lookup(root, "chartz", get)).toEqual({ near: ["chart.js", "chartist"] });
		expect(await p.lookup(root, "down", async () => undefined)).toBeUndefined();
	});
	it("adds with the project's own package manager", () => {
		expect(p.add(root, "chart.js", "4.5.1")).toBe("run `npm install chart.js@4.5.1`");
		expect(p.add(project({ "package.json": "{}", "pnpm-lock.yaml": "" }), "chart.js", "4.5.1")).toBe("run `pnpm add chart.js@4.5.1`");
		expect(p.add(project({ "package.json": "{}", "yarn.lock": "" }), "chart.js")).toBe("run `yarn add chart.js`");
	});
});

describe("PyPI", () => {
	const p = python.packages!;
	it("reads the three ways a project writes down its libraries, with any spelling of a name", () => {
		expect(p.declared(project({ "requirements.txt": "# tools\nPDF_Kit>=2\n" }), "pdf-kit")).toBe(true);
		expect(p.declared(project({ "pyproject.toml": '[project]\ndependencies = ["pdf.kit>=2"]\n' }), "pdf-kit")).toBe(true);
		expect(p.declared(project({ "pyproject.toml": '[tool.poetry.dependencies]\npython = "^3.11"\npdf-kit = "^2.0"\n\n[tool.other]\nnot-this = "1"\n' }), "PDF_Kit")).toBe(true);
		expect(p.declared(project({ "requirements.txt": "requests\n" }), "pdf-kit")).toBe(false);
	});
	it("knows what comes with Python", async () => { expect(await Promise.all(["json", "dataclasses", "pdfkit"].map((n) => p.builtIn(n)))).toEqual([true, true, false]); });
	it("gives the version and the Python it needs", async () => {
		expect(await p.lookup("", "PDF_Kit", get)).toEqual({ name: "PDF_Kit", version: "2.1.0", about: "Writes PDF files", needs: "Python >=3.9" });
		expect(await p.lookup("", "nothing-like-it", get)).toEqual({ near: [] });
	});
	it("adds where the project keeps its list", () => {
		expect(p.add(project({ "requirements.txt": "", ".venv/bin/python": "" }), "pdf-kit", "2.1.0")).toBe("add the line `pdf-kit==2.1.0` to requirements.txt and run `.venv/bin/python -m pip install -r requirements.txt`");
		expect(p.add(project({ "a.py": "" }), "pdf-kit", "2.1.0")).toContain("create requirements.txt with the line `pdf-kit==2.1.0`");
		expect(p.add(project({ "pyproject.toml": "[project]", "uv.lock": "" }), "pdf-kit", "2.1.0")).toBe("run `uv add pdf-kit==2.1.0`");
		expect(p.add(project({ "pyproject.toml": "[project]" }), "pdf-kit", "2.1.0")).toContain("to `dependencies` in pyproject.toml");
	});
});

describe("Maven Central", () => {
	const p = java.packages!;
	const dep = (g: string, a: string, v?: string) => `<dependency><groupId>${g}</groupId><artifactId>${a}</artifactId>${v ? `<version>${v}</version>` : ""}</dependency>`;
	const pom = (deps: string, parent = "") => project({ "pom.xml": `<project>${parent}<dependencies>${deps}</dependencies></project>` });
	it("knows what a pom or a Gradle build has; one in a comment does not count", () => {
		const root = pom(`${dep("org.apache.poi", "poi", "5.2.3")}<!-- ${dep("com.x", "big", "1")} -->`);
		expect([p.declared(root, "org.apache.poi:poi"), p.declared(root, "poi"), p.declared(root, "com.x:big")]).toEqual([true, true, false]);
		expect(p.declared(project({ "build.gradle": 'plugins { id "java" }\ndependencies {\n  implementation "com.x:big:1.0"\n}\n' }), "com.x:big")).toBe(true);
	});
	it("takes the newest release by number, not a candidate", async () => { expect(await p.lookup(pom(""), "com.x:big", get)).toEqual({ name: "com.x:big", version: "1.10.0" }); });
	it("takes the version of the part of the same library that is there", async () => {
		expect(await p.lookup(pom(dep("org.apache.poi", "poi", "5.2.3")), "org.apache.poi:poi-ooxml", get)).toMatchObject({ version: "5.2.3" });
		expect(await p.lookup(pom(dep("org.apache.poi", "poi", "${poi.version}")), "org.apache.poi:poi-ooxml", get)).toMatchObject({ version: "${poi.version}" });
		expect(await p.lookup(pom(""), "org.apache.poi:poi-ooxml", get)).toMatchObject({ version: "5.10.0" });
	});
	it("says how to write it in each build file, without a version where Spring Boot sets it", () => {
		expect(p.add(pom(""), "com.x:big", "1.10.0")).toBe(`add to <dependencies> in pom.xml: \`${dep("com.x", "big", "1.10.0")}\``);
		expect(p.add(project({ "build.gradle": 'plugins { id "java" }' }), "com.x:big", "1.10.0")).toBe('add to `dependencies` in build.gradle: `implementation "com.x:big:1.10.0"`');
		expect(p.add(project({ "build.gradle.kts": "plugins { java }" }), "com.x:big", "1.10.0")).toBe('add to `dependencies` in build.gradle.kts: `implementation("com.x:big:1.10.0")`');
		expect(p.add(pom("", "<parent><artifactId>spring-boot-starter-parent</artifactId></parent>"), "org.springframework.boot:spring-boot-starter-web", "3.4.0")).not.toContain("<version>");
	});
	it("a bare name is not asked for", async () => { asked.length = 0; expect(await p.lookup(pom(""), "jackson", get)).toEqual({ near: [] }); expect(asked).toEqual([]); });
});

it("names and versions as they are written", () => {
	expect(["chart.js@4.4.0", "@acme/new@1.0.0", "pdf-kit==2.1", "com.x:big:1.2.3", "com.x:big", "@acme/new"].map(namedVersion)).toEqual([{ name: "chart.js", version: "4.4.0" }, { name: "@acme/new", version: "1.0.0" }, { name: "pdf-kit", version: "2.1" }, { name: "com.x:big", version: "1.2.3" }, { name: "com.x:big" }, { name: "@acme/new" }]);
	expect(["chart.js", "@a/b", "g.h:a-b"].every((n) => PACKAGE_NAME.test(n))).toBe(true);
	expect(["--save", "../x", "a b", "x;rm", "http://x.y/z", "$(id)"].some((n) => PACKAGE_NAME.test(n))).toBe(false);
	expect(["5.2.3", "2.0.0.Final", "33.0-jre"].every(isRelease)).toBe(true);
	expect(["2.0.0-RC1", "3.0.0-M2", "1.0b2", "1.0.0-alpha.1", "1-SNAPSHOT"].some(isRelease)).toBe(false);
});

describe("the plan's lines about libraries", () => {
	const plan = (lines: string) => parsePlanText(`REUSE: nothing\n${lines}\nTASK 1: Draw it\nCOVERS: r1\nDO: Write src/chart.js.`, { args: false })!;
	it("are read in the ways models write them", () => {
		expect(plan("LIBRARY: `chart.js` for drawing the bars\nLIBRARY: @acme/new@1.0.0 (for the export)\nFROM USER: the address of the report server.")).toMatchObject({ libraries: [{ name: "chart.js", why: "drawing the bars" }, { name: "@acme/new@1.0.0", why: "the export" }], fromUser: ["the address of the report server"] });
		expect(plan("**LIBRARY:** com.x:big - for sorting").libraries).toEqual([{ name: "com.x:big", why: "sorting" }]);
		expect(plan("LIBRARY: chart.js, pdfkit").libraries?.map((l) => l.name)).toEqual(["chart.js", "pdfkit"]);
	});
	it("say nothing when none is needed", () => { for (const l of ["", "LIBRARY: none\nFROM USER: nothing", "LIBRARY: no library is needed"]) { const p = plan(l); expect([p.libraries, p.fromUser]).toEqual([undefined, undefined]); } });
	it("are part of the form", () => { expect(planTextRequest(true)).toContain("FROM USER: <what>"); expect(planTextRequest(true, undefined, "group:artifact")).toContain("LIBRARY: <its name in the package registry, as group:artifact> for"); });
});
