/**
 * Positive control for the CSV scenarios' functional checks: a known-correct implementation must pass every
 * check. Run it after any change to the checks (`npm run eval:reference`); a check that fails correct code is
 * as wrong as one that passes broken code.
 *
 * It copies the project repo (KRONYX_EVAL_PROJECT_REPO), adds the scenario fixtures, drops in the reference
 * ThreadEstimator and its tests from eval/reference/, and runs both scenarios' checks. Exit 1 if any fails.
 * `--impl=<ThreadEstimator.java>` runs the checks on another implementation instead (a negative control: a mutant with a
 * known bug must fail the check for that bug).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { workspaceCopy } from "./engine";
import { advancedCsvChecks, advancedCsvFixtures, csvFixtures, csvInputChecks, loadProjectRepo } from "./scenarios";

const repo = loadProjectRepo();
if (!repo) {
	console.error("KRONYX_EVAL_PROJECT_REPO is not set in .env.eval");
	process.exit(2);
}
const root = workspaceCopy(repo);
csvFixtures(root);
advancedCsvFixtures(root);
const ref = path.join(process.cwd(), "eval/reference/threadestimator-csv-advanced");
const pkg = "com/threadestimator";
const impl = process.argv.find((a) => a.startsWith("--impl="))?.slice(7);
fs.copyFileSync(impl ? path.resolve(impl) : path.join(ref, "ThreadEstimator.java"), path.join(root, "src/main/java", pkg, "ThreadEstimator.java"));
fs.copyFileSync(path.join(ref, "ThreadEstimatorCliTest.java"), path.join(root, "src/test/java", pkg, "ThreadEstimatorCliTest.java"));

const results = [
	...advancedCsvChecks(root).map((c) => ({ ...c, scenario: "csv-advanced" })),
	...csvInputChecks(root).map((c) => ({ ...c, scenario: "csv-input" })),
];
for (const c of results) console.log(`${c.pass ? "PASS" : "FAIL"} [${c.scenario}] ${c.name}${c.pass ? "" : ` | ${c.detail}`}`);
const failed = results.filter((c) => !c.pass).length;
const what = impl ? `on ${impl}` : "on the reference implementation";
console.log(failed ? `\n${failed} check(s) fail ${what}${impl ? "." : ": fix the check."}` : `\nAll ${results.length} checks pass ${what}.`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
