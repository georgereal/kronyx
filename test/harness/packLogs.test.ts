import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { packLogs, pickLogs, projectFiles, redact } from "../../eval/packLogs";

it("a cap never costs a rare failure its only log", () => {
	const kinds = new Map([["common", ["a", "b", "c", "d"]], ["rare", ["z"]]]);
	expect(pickLogs(kinds, () => 10, 30)).toEqual(["z", "d", "c"]);
	expect(pickLogs(kinds, () => 10, 1000)).toHaveLength(5);
});

it("blanks credentials and leaves the log's text alone", () => {
	const key = `sk-or-v1-${"a1".repeat(20)}`;
	const line = JSON.stringify({ type: "tool.requested", input: { command: `OPENROUTER_API_KEY=${key} run; curl -H "Authorization: Bearer ${"x".repeat(30)}"` } });
	const out = redact(line);
	expect(out).not.toContain(key);
	expect(out).not.toContain("x".repeat(30));
	expect(() => JSON.parse(out)).not.toThrow();
	const plain = JSON.stringify({ text: 'mvn -q test --sort=size "[alpha](https://github.com/acme/alpha)" token count: 12000 maxTokens: 50000000' });
	expect(redact(plain)).toBe(plain);
});

it("packs the failing logs, the report and the project, without dot files or build output", () => {
	const root = mkdtempSync(path.join(tmpdir(), "pack-"));
	const put = (p: string, s: string) => { mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); writeFileSync(path.join(root, p), s); return path.join(root, p); };
	for (const p of ["proj/pom.xml", "proj/src/A.java", "proj/.env", "proj/.git/config.md", "proj/target/B.java", "proj/notes.bin"]) put(p, "x");
	expect(projectFiles(path.join(root, "proj")).sort()).toEqual(["pom.xml", "src/A.java"]);
	const out = path.join(root, "failed-logs.zip");
	const r = packLogs({ out, report: put("report.md", "r"), kinds: new Map([["k", ["m/r1", "m/gone"]]]), fileOf: new Map([["m/r1", put("logs/r1.jsonl", `{"type":"user.input","text":"go"}\n{"type":"model.wire","seq":2,"wire":{"request":"the request again"}}\n{"type":"tool.finished","output":"says \\"type\\":\\"model.wire\\", here"}\n`)]]), project: path.join(root, "proj") });
	expect(r).toMatchObject({ logs: 1, of: 2, projectFiles: 2 });
	const names = execFileSync("unzip", ["-Z1", out], { encoding: "utf8" }).split("\n").filter((n) => n && !n.endsWith("/")).sort();
	expect(names).toEqual(["logs.tar.xz", "project/pom.xml", "project/src/A.java", "report.md"]);
	execFileSync("unzip", ["-q", out, "logs.tar.xz", "-d", root]);
	const log = execFileSync("tar", ["-xJOf", path.join(root, "logs.tar.xz"), "logs/m/r1/session.jsonl"], { encoding: "utf8" });
	expect(log.trim().split("\n").map((l) => JSON.parse(l).type)).toEqual(["user.input", "model.wire", "tool.finished"]);
	expect(log).not.toContain("the request again");
});
