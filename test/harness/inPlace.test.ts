import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { assertPristine, diffTree, readManifest, restoreTree } from "../../eval/inPlace";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A project with source files, a backup of it, and a manifest in shasum format. */
function fixture() {
	const root = mkdtempSync(path.join(os.tmpdir(), "inplace-"));
	const src = path.join(root, "src/main/java/App.java");
	mkdirSync(path.dirname(src), { recursive: true });
	writeFileSync(src, "class App {}\n");
	mkdirSync(path.join(root, ".kronyx/harness"), { recursive: true });
	writeFileSync(path.join(root, ".kronyx/harness/Session.jsonl"), "{\"seq\":1}\n");
	const backupDir = mkdtempSync(path.join(os.tmpdir(), "backup-"));
	const tar = path.join(backupDir, "tree.tar");
	execFileSync("tar", ["-cf", tar, "-C", root, "."]);
	const manifestFile = path.join(backupDir, "manifest.sha256");
	writeFileSync(manifestFile, `${sha("class App {}\n")}  ./src/main/java/App.java\n${sha("{\"seq\":1}\n")}  ./.kronyx/harness/Session.jsonl\n`);
	return { root, src, tar, manifest: readManifest(manifestFile) };
}

describe("in-place evaluation: the contract covers project source, not the IDE's live files", () => {
	it("an IDE session log and build output that changed do not fail the pristine check", () => {
		const f = fixture();
		writeFileSync(path.join(f.root, ".kronyx/harness/Session.jsonl"), "{\"seq\":2}\n");
		mkdirSync(path.join(f.root, "target"), { recursive: true });
		writeFileSync(path.join(f.root, "target/inputFiles.lst"), "changed");
		expect(() => assertPristine(f.root, f.manifest)).not.toThrow();
	});

	it("a changed source file still fails the pristine check", () => {
		const f = fixture();
		writeFileSync(f.src, "class App { int x; }\n");
		expect(() => assertPristine(f.root, f.manifest)).toThrow(/changed/);
	});

	it("restore brings source back and removes extra source files, and never touches the IDE's live log", () => {
		const f = fixture();
		writeFileSync(f.src, "class App { broken }\n");
		writeFileSync(path.join(f.root, "src/main/java/Extra.java"), "class Extra {}\n");
		writeFileSync(path.join(f.root, ".kronyx/harness/Session.jsonl"), "{\"seq\":999}\n");
		restoreTree(f.root, f.tar, f.manifest);
		expect(readFileSync(f.src, "utf8")).toBe("class App {}\n");
		expect(existsSync(path.join(f.root, "src/main/java/Extra.java"))).toBe(false);
		expect(readFileSync(path.join(f.root, ".kronyx/harness/Session.jsonl"), "utf8")).toBe("{\"seq\":999}\n");
		expect(diffTree(f.root, f.manifest)).toEqual({ missing: [], changed: [], extra: [] });
	});
});
