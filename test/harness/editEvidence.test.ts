import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { EditEvidence, replayPath } from "../../eval/editEvidence";
import { fileHash } from "../../src/harness/tools/requirements";
import { editCapture, editHash, recordEditBase, type EditBase } from "../../src/tools/editCapture";
import { parseSessionEvent } from "../../src/harness/core/contracts";

const file = "A.java";
const text = "class A {}\r\n";
const meta = { seq: 1, runId: "r", at: 1 };
const read = (e: EditEvidence) => e.before(file, () => undefined, () => "stale");
it("uses a hash-checked observation after transformed writes and invalidates it on changes", () => {
	const e = new EditEvidence();
	const change = (hash: string) => e.event({ ...meta, type: "workspace.changed", changes: [{ path: file, kind: "modified", content: text, hash }] });
	e.invalidate(file);
	change(fileHash(text));
	expect(read(e)?.text).toBe(text);
	change("invalid");
	expect(read(e)).toBeUndefined();
	change(fileHash(text));
	e.event({ ...meta, type: "workspace.changed", changes: [{ path: file, kind: "deleted" }] });
	expect(read(e)).toBeUndefined();
});

it("matches the baseline against every numbered line and preserves actual line endings", () => {
	const root = mkdtempSync(path.join(tmpdir(), "edit-evidence-"));
	const e = new EditEvidence();
	const before = () => e.before(file, () => root, () => undefined);
	e.event({ ...meta, type: "run.facts", text: "", files: [{ path: file, block: "A.java (lines 1-1 of 1):\n1| class A {}" }] });
	writeFileSync(path.join(root, file), "class B {}");
	expect(before()).toBeUndefined();
	writeFileSync(path.join(root, file), text);
	expect(before()?.text).toBe(text);
	e.invalidate(file);
	expect(before()).toBeUndefined();
	expect(replayPath("some/../../escaped.java")).toBeUndefined();
});

it("resolves earlier snapshots by hash and fails closed on missing, corrupt or withheld content", () => {
	const e = new EditEvidence();
	const ref = { path: file, hash: editHash(text) };
	expect(e.snapshot(file, ref)).toBeUndefined();
	e.event(parseSessionEvent({ ...meta, type: "tool.finished", name: "edit_file", callId: "e", ok: false, output: "refused", editBase: { ...ref, content: text } }));
	expect(e.snapshot(file, ref)).toBe(text);
	expect(e.snapshot(file, { ...ref, content: "tampered" })).toBeUndefined();
	expect(e.snapshot("B.java", ref)).toBeUndefined();
	expect(e.snapshot(file, { path: file, omitted: "sensitive" })).toBeUndefined();
});

it("withholds sensitive text and bounds the capture even when a tool fails", async () => {
	const bases: EditBase[] = [];
	await editCapture.run({ secrets: () => ["private-token-123"], record: (b) => bases.push(b) }, async () => {
		const ignore = async () => ({ dirs: new Set<string>(), files: new Set(["ignored.java"]) });
		await recordEditBase(".env", text, ignore);
		await recordEditBase("ignored.java", text, ignore);
		await recordEditBase(file, "private-token-123", ignore);
		await recordEditBase(file, "x".repeat(800_001), ignore);
	});
	expect(bases.map((b) => "omitted" in b && b.omitted)).toEqual(["sensitive", "sensitive", "sensitive", "oversize"]);
});
