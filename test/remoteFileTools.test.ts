import { describe, expect, it } from "vitest";
import type { AgentTool, AgentToolContext } from "@cline/shared";
import type { SandboxHandle } from "../src/sandbox/provider";
import { createRemoteFileTools } from "../src/tools/remoteFileTools";

const ctx = { agentId: "test", iteration: 1 } as AgentToolContext;

/** In-memory sandbox: file contents in a map, `test -e` answered from it. */
function fakeSandbox(files: Record<string, string>) {
	const store = new Map(Object.entries(files));
	const sandbox = {
		run: async (command: string) => {
			const m = /^test -e "(.+)"$/.exec(command);
			if (m) return { exitCode: store.has(m[1]!) ? 0 : 1, stdout: "", stderr: "" };
			return { exitCode: 0, stdout: "", stderr: "" };
		},
		readFile: async (p: string) => {
			if (!store.has(p)) throw new Error("ENOENT");
			return store.get(p)!;
		},
		writeFile: async (p: string, content: string) => {
			store.set(p, content);
		},
	} as unknown as SandboxHandle;
	return { sandbox, store };
}

describe("remoteFileTools edit_file (cloud path parity)", () => {
	it("applies matching edits, reports the skipped one, and still writes", async () => {
		const { sandbox, store } = fakeSandbox({ "/w/a.ts": "one\ntwo\nthree\n" });
		const tools = new Map(createRemoteFileTools(sandbox, "/w").map((t) => [t.name, t] as [string, AgentTool<any, string>]));
		const out = await tools.get("edit_file")!.execute(
			{ path: "a.ts", edits: [
				{ old_text: "one", new_text: "1" },
				{ old_text: "missing", new_text: "x" },
				{ old_text: "three", new_text: "3" },
			] },
			ctx,
		);
		expect(out).toContain("applied 2 of 3 edits");
		expect(out).toContain("Edit 2 NOT applied");
		expect(out).toContain("Re-issue only the edits that were not applied");
		expect(store.get("/w/a.ts")).toBe("1\ntwo\n3\n");
	});

	it("throws unchanged when no edit applies", async () => {
		const { sandbox, store } = fakeSandbox({ "/w/a.ts": "one\n" });
		const tools = new Map(createRemoteFileTools(sandbox, "/w").map((t) => [t.name, t] as [string, AgentTool<any, string>]));
		await expect(tools.get("edit_file")!.execute({ path: "a.ts", edits: [{ old_text: "nope", new_text: "x" }] }, ctx)).rejects.toThrow(/Edit 1/);
		expect(store.get("/w/a.ts")).toBe("one\n");
	});
});

describe("remote edit output carries the updated content", () => {
	it("small files echo the full file in read_file numbering", async () => {
		const { sandbox } = fakeSandbox({ "/w/a.ts": "alpha\nbeta\n" });
		const tools = new Map(createRemoteFileTools(sandbox, "/w").map((t) => [t.name, t] as [string, AgentTool<any, string>]));
		const out = await tools.get("edit_file")!.execute({ path: "a.ts", edits: [{ old_text: "beta", new_text: "BETA" }] }, ctx);
		expect(out).toContain("applied 1 of 1");
		expect(out).toContain("Current content of a.ts (lines 1-2 of 2):");
		expect(out).toContain("2| BETA");
	});
});
