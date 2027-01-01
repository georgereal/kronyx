/**
 * Controls for eval/projects: the start must fail some hidden test and pass its own, and the reference must pass everything.
 * `npm run eval:projects [-- --only=<id>,<id>]`. Run it after any change to a project or to the runner.
 */
import * as fs from "node:fs";
import { excelStream } from "./excelStream";
import { PROJECTS as TIERED, projectChecks, projectWorkspace } from "./projects";

const PROJECTS = [...TIERED, ...[excelStream()].flatMap((p) => p ?? [])];
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
let bad = 0;
for (const p of PROJECTS.filter((x) => !only || only.includes(x.id))) {
	const start = projectWorkspace(p);
	const done = projectWorkspace(p, "reference");
	try {
		const s = projectChecks(p, start);
		const r = projectChecks(p, done);
		const unmet = s.slice(3).filter((c) => !c.pass);
		const wrong = [...(s[0]!.pass ? [] : [`the start does not build or pass: ${s[0]!.detail}`]), ...(unmet.length ? [] : ["the start already passes every hidden test"]), ...r.filter((c) => !c.pass).map((c) => `the reference fails "${c.name}": ${c.detail}`)];
		bad += wrong.length;
		console.log(`${wrong.length ? "BAD " : "ok  "} ${p.id}: the start fails ${unmet.length} of ${s.length - 3} hidden tests, the reference passes ${r.filter((c) => c.pass).length} of ${r.length} checks`);
		for (const w of wrong) console.log(`     ${w}`);
	} finally {
		for (const d of [start, done]) fs.rmSync(d, { recursive: true, force: true });
	}
}
process.exit(bad ? 1 : 0);
