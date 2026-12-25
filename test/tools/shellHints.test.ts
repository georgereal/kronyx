/** Solar adv-v1 T34–T43: GNU-style `sed -i` on macOS failed four times, and a `sed … && mvn compile`
 *  whose sed failed was counted as a failed compile, so the real compile was refused three times. */
import { describe, expect, it } from "vitest";
import { bsdSedInPlaceHint } from "../../src/tools/shellHints";
import { CHAIN_STOPPED_MARK, chainStoppedBeforeVerification, verificationExitCanBeMasked } from "../../src/harness/tools/verification";
import { builtinRules } from "../../src/harness/defaults/steering";
import type { HookRule } from "../../src/harness/core/contracts";
import type { SteerContext } from "../../src/harness/defaults/steering";
import { emptyLedger } from "../../src/harness/core/taskLedger";

const T34 = "cd /ws && sed -i 's/List<ExcelReader.Row>/List<ExcelReader.ReportRow>/g; s/ExcelReader.Row r/ExcelReader.ReportRow r/g' src/test/java/A.java src/test/java/B.java && mvn -q compile 2>&1 | tail -40";
const SED_ERROR = '[harness: removed 4 IDE-compiled class file(s) with baked-in compile errors before building (target/classes/A.class, …) — the build below reflects current sources]\nsed: 1: "src/test/java/com/threa ...": bad flag in substitute command: \'/\'';

describe("BSD sed in-place hint", () => {
	it("explains the suffix argument when BSD sed rejects a GNU-style -i", () => {
		expect(bsdSedInPlaceHint(T34, SED_ERROR)).toContain("sed -i ''");
		// The masked shape (T41: `; echo done`, exit 0) gets it too.
		expect(bsdSedInPlaceHint("sed -i 's/a/b/' f.java && grep -n x f.java; echo done", 'sed: 1: "f.java": bad flag in substitute command: \'/\'\ndone')).toBeDefined();
	});
	it("stays silent for a correct BSD call, GNU sed errors, or other failures", () => {
		expect(bsdSedInPlaceHint("sed -i '' 's/a/b/' f", 'sed: 1: "s/a/b": unterminated substitute pattern')).toBeUndefined();
		expect(bsdSedInPlaceHint("sed -i 's/a/b' f", "sed: -e expression #1, char 5: unterminated `s' command")).toBeUndefined();
		expect(bsdSedInPlaceHint("mvn compile", "[ERROR] boom")).toBeUndefined();
	});
});

describe("an && chain that stopped before its build", () => {
	it("names the command that failed when the build never started", () => {
		expect(chainStoppedBeforeVerification(T34, SED_ERROR)).toBe("sed");
	});
	it("does not claim it when the build ran, or when control flow is not a pure && chain", () => {
		expect(chainStoppedBeforeVerification(T34, "[ERROR] /ws/A.java:[3,5] cannot find symbol")).toBeUndefined();
		expect(chainStoppedBeforeVerification("sed -i '' x f; mvn compile", 'sed: 1: "x": invalid command code x')).toBeUndefined();
		expect(chainStoppedBeforeVerification("mvn compile && sed -n 1p f", 'sed: 1: "x": bad')).toBeUndefined();
	});
	it("makes the outcome unknown, so the next real compile is not refused as a rerun", async () => {
		const marked = `exit 1\n${SED_ERROR}\n(${CHAIN_STOPPED_MARK} (sed failed), so this result says nothing about the build.)`;
		expect(verificationExitCanBeMasked(T34, marked)).toBe(true);

		const registered = builtinRules({ writable: true });
		const before = registered.find((r) => r.rule.id === "implementation.verify-before-reconstruction")!.rule as HookRule<SteerContext["beforeTool"]>;
		const after = registered.find((r) => r.rule.id === "implementation.verify-before-reconstruction.state")!.rule as HookRule<SteerContext["afterTool"]>;
		const call = (name: string, input: unknown, turn: number) => ({ callId: `${name}-${turn}`, name, input });
		await after.decide({ call: call("write_file", { path: "src/A.java", content: "class A {}" }, 1), ok: true, output: "", ledger: emptyLedger(), turn: 1 });
		await after.decide({ call: call("run_command", { command: T34 }, 2), ok: false, output: marked, ledger: emptyLedger(), turn: 2 });
		expect(await before.decide({ call: call("run_command", { command: "mvn -q compile 2>&1 | head -40" }, 3), ledger: emptyLedger(), outcomes: {}, turn: 3 })).toEqual({ kind: "allow" });
	});
});
