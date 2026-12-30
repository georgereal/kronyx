/** The eval driver deletes the Java index its own runs left in the editor profile, and nothing else. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { dropEditorCaches } from "../eval/editorCache";

const profile = () => {
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-profile-"));
	const add = (id: string, folder?: string) => {
		const at = path.join(dir, "User/workspaceStorage", id);
		mkdirSync(path.join(at, "redhat.java/jdt_ws"), { recursive: true });
		writeFileSync(path.join(at, "state.vscdb"), "kept");
		if (folder) writeFileSync(path.join(at, "workspace.json"), JSON.stringify({ folder }));
	};
	add("a", "file:///private/var/T/kronyx-eval-ws-AAAAAA");
	add("b", "file:///private/var/T/kronyx-eval-ws-BBBBBB");
	add("mine", "file:///Users/me/kronyx-eval-ws-notes/app");
	add("unknown");
	const has = () => ["a", "b", "mine", "unknown"].filter((id) => existsSync(path.join(dir, "User/workspaceStorage", id, "redhat.java")));
	return { dir, has };
};

it("deletes only this run's index", async () => {
	const p = profile();
	expect(await dropEditorCaches(p.dir, { only: "/var/T/kronyx-eval-ws-AAAAAA", busy: () => false })).toBe(1);
	expect(p.has()).toEqual(["b", "mine", "unknown"]);
	expect(existsSync(path.join(p.dir, "User/workspaceStorage/a/state.vscdb"))).toBe(true);
});
it("without a run, every eval folder that is not in use, and no other folder", async () => {
	const p = profile();
	expect(await dropEditorCaches(p.dir, { busy: (d) => d.includes("/b/") })).toBe(1);
	expect(p.has()).toEqual(["b", "mine", "unknown"]);
});
it("a profile that is not there is no error", async () => expect(await dropEditorCaches("/nowhere")).toBe(0));
