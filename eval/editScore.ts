/**
 * Every way a tool call for an edit can be written wrongly (PLAN-030), run against the real tools and judged by the file they leave.
 * One valid edit of each kind is taken and misshapen in one way at a time.
 *
 *   npm run edit-score                 the counts, and each case that is wrong or answered unclearly
 *   npm run edit-score -- --only=tab   those cases, with the call and the answer
 *
 *   applied   the file is what the edit was meant to make it
 *   told      the call was cut off and written as it came, and the answer names the line that is broken
 *   refused   the file is as it was, and the answer names what to send
 *   unclear   the file is as it was, and the answer does not say what was wrong with the call
 *   wrong     the file is something else
 */
import { LEFT_BROKEN } from "../src/tools/settleEdit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { EDIT_CASES, FILE, GOAL, OTHER } from "./faults/edits";
import { runEditCall } from "./faults/runEdit";

export interface EditResult { name: string; verdict: "applied" | "refused" | "told" | "unclear" | "wrong"; out: string }

export async function scoreEdits(): Promise<EditResult[]> {
	const base = mkdtempSync(path.join(tmpdir(), "edits-"));
	try {
		const cases = Object.entries(EDIT_CASES);
		const results: EditResult[] = [];
		const one = async ([name, c]: (typeof cases)[number], i: number): Promise<EditResult> => {
			const root = path.join(base, String(i));
			mkdirSync(path.join(root, "src"), { recursive: true });
			const before = c.file ?? FILE;
			writeFileSync(path.join(root, "src/Rows.java"), before);
			writeFileSync(path.join(root, "src/Main.java"), OTHER);
			const out = await runEditCall(root, c.tool ?? "edit_file", c.input(root));
			const after = readFileSync(path.join(root, "src/Rows.java"), "utf8");
			const goal = c.goal ?? (c.file ? undefined : GOAL);
			const verdict = after === goal ? (c.mustSay && !c.says?.test(out) ? "unclear" : "applied") : after !== before && c.mayRefuse && out.includes(LEFT_BROKEN) ? "told" : after !== before || readFileSync(path.join(root, "src/Main.java"), "utf8") !== OTHER ? "wrong" : !c.says || c.says.test(out) ? "refused" : "unclear";
			return { name, verdict, out: c.mayRefuse || verdict !== "refused" ? out : `(could be applied) ${out}` };
		};
		// Each case starts a Java parser with a time limit: all at once, some would run out of time and be judged without it.
		let next = 0;
		await Promise.all(Array.from({ length: 4 }, async () => { for (let i = next++; i < cases.length; i = next++) results[i] = await one(cases[i]!, i); }));
		return results;
	} finally { rmSync(base, { recursive: true, force: true }); }
}

if (process.argv[1]?.includes("editScore")) void scoreEdits().then((all) => {
	const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
	console.log(`${all.length} calls — ${["applied", "told", "refused", "unclear", "wrong"].map((v) => `${v} ${all.filter((r) => r.verdict === v).length}`).join(", ")}`);
	for (const r of all) if (only ? r.name.includes(only) : r.verdict !== "applied") console.log(`${r.verdict.padEnd(8)} ${r.name}: ${r.out.replace(/\s*\n\s*/g, " | ").slice(0, only ? 2000 : 330)}`);
});
