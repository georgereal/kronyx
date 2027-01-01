/**
 * The task the first runs were made with: stream a large Excel sheet instead of loading it. The project is the user's own
 * (KRONYX_EVAL_PROJECT_REPO), so only the tests that judge a run and a solution one of those runs made are kept here.
 */
import * as path from "node:path";
import { loadProjectRepo } from "./projectRepo";
import type { EvalProject } from "./projects";

/** As the user wrote it: sentences, no list. */
export const EXCEL_STREAM_TASK = "Improve the Excel reader capability in this project. Rework xlsx reading so rows are streamed or processed iteratively for large sheets instead of loading the whole workbook into memory. Formula cells must be read as cached/evaluated values rather than formula text or blanks, preserving numeric and string behavior. Preserve the existing output format, the public read API, and position-independent githuburl, reponame, and filesize header handling. Use Apache POI streaming/XSSF event reader APIs or an equivalent row-event implementation. Add or update tests covering multi-row input and numeric/string formula results. Done means the production read path no longer constructs a full XSSFWorkbook, formula handling is correct, mvn compile succeeds, and mvn test passes.";

export function excelStream(): EvalProject | undefined {
	const start = loadProjectRepo();
	return start ? { id: "threadestimator-excel-streaming", kind: "feature", language: "java", stack: "maven", tier: "advanced", task: EXCEL_STREAM_TASK, dir: path.join(process.cwd(), "eval/tasks/excel-stream"), start } : undefined;
}
