import { describe, expect, it } from "vitest";
import { dropFailedEdits, wholeCallsOnly } from "../../src/context/adapters/harnessProjection";
import type { ModelPort, ToolPort } from "../../src/harness/core/contracts";
import { MemoryEventLog } from "../../src/harness/core/eventLog";
import { HarnessLoop } from "../../src/harness/core/loop";
import type { Message } from "../../src/harness/core/projections";
import { lineRangeDamage, type FixTrial } from "../../src/tools/matching";

const FILE = `class A {
    void run(List<String> in) {
        // If none, use the default
        if (in.isEmpty()) {
            in.add("d");
        }

        // Each input
        for (String p : in) {
            read(p, 1);
        }
        done();
    }
}`;

describe("a range edit that starts with the end of another block", () => {
	it("says which lines to leave out, and the range the rest fits", () => {
		const text = `} else {
                stop();
            }
        }

        // If none, use the default
        if (in.isEmpty()) {
            in.add("d");
        }

        // Each input
        for (String p : in) {
            read(p);
        }`;
		const lines = FILE.split("\n");
		const after = [...lines.slice(0, 8), text, ...lines.slice(11)].join("\n");
		const trial: FixTrial = {};
		const said = lineRangeDamage("A.java", FILE, after, lines.slice(8, 11).join("\n"), text, 9, 11, trial)!;
		expect(said).toContain("The first 4 lines of your new_text, `} else {` to `}`");
		expect(said).toContain("take them out");
		// The harness leaves them out itself, and puts the rest where it fits.
		expect(trial.range).toEqual({ s: 3, e: 11 });
		expect(trial.done).toContain("so the harness left them out");
	});
});

describe("repeated refused range edits", () => {
	it("keep only the newest whole", () => {
		const big = "y".repeat(3000);
		const edit = (n: number): Message[] => [
			{ kind: "assistant", text: "", toolCalls: [{ callId: `e${n}`, name: "replace_lines", input: { path: "A.java", start_line: 1, end_line: 2, new_text: big } }], seq: n * 10 } as Message,
			{ kind: "tool", callId: `e${n}`, name: "replace_lines", ok: false, output: "tool error: nothing was written", seq: n * 10 + 1 } as Message,
		];
		const json = JSON.stringify(wholeCallsOnly(dropFailedEdits([...edit(1), ...edit(2), ...edit(3)])));
		expect(json.split(big).length - 1).toBe(1);
	});
});

describe("log_slice", () => {
	it("gives tool output, not the harness's records", async () => {
		const tools: ToolPort = { specs: () => [{ name: "run_command", description: "", inputSchema: { type: "object" } }], execute: async () => ({ ok: true, output: "seven files" }) };
		let turn = 0;
		const model: ModelPort = { complete: async () => (++turn === 1 ? { text: "", toolCalls: [{ callId: "c", name: "run_command", input: { command: "ls" } }] } : turn === 2 ? { text: "", toolCalls: [{ callId: "s", name: "log_slice", input: { from: 1, to: 100 } }] } : { text: "done", toolCalls: [] }) };
		const log = new MemoryEventLog(() => 1);
		await new HarnessLoop({ runId: "r", log, model, tools }).run("count the files");
		const out = (await log.read()).find((e) => e.type === "tool.finished" && e.callId === "s");
		expect(out?.type === "tool.finished" && out.output).toBe("seven files");
	});
});
