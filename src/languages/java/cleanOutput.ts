/**
 * Build output without the lines that say nothing about the project (vscode-free). Three kinds go, and nothing else:
 * lines the build tool writes about itself (progress, help links), an error or a message it prints a second time, and stack frames of
 * libraries. Of a trace stay the exception with its whole message, every cause, each frame of the project, and the
 * library call the project made. What a program or a test printed is never touched. Measured on the recorded runs: a
 * quarter of the build output was compile errors under a 90-character temp path, most of them listed twice.
 */
import gradle from "./rules/gradle.json";
import maven from "./rules/maven.json";

const TOOL = /(?:^|[\s;&|(/])(?:mvnw?|gradlew?|javac?)(?=\s|$)/;

/** Lines Maven and Gradle write about themselves, from their files, and the harness's own. */
const ABOUT_ITSELF = new RegExp([...[maven, gradle].flatMap((f) => f.tool.noise), String.raw`^\[harness: removed \d+ IDE-compiled class`].join("|"));
/** As Maven writes it, with the column: without one, two errors on a line look like one listed twice. */
const ERROR_AT = /^\[ERROR\]\s+(\S+\.java:\[\d+,\d+\]\s.*)$/;
/** What javac adds below an error, indented. */
const DETAIL = /^(?:\[ERROR\]\s)?\s{2,}\S/;
const TIMES = /\s+\[× \d+ occurrences in output\]$/;

const FRAME = /^(?:\[ERROR\]\s*)?\s+at\s+(?:[\w.$-]+(?:@[\w.-]+)?\/)?([\w$.<>]+)\(([^)]*)\)/;
const MORE = /^(?:\[ERROR\]\s*)?\s+\.\.\. \d+ (?:more|common frames omitted)/;
const LIBRARY = /^(?:java|javax|jdk|sun|com\.sun|junit|kotlin|scala|org\.(?:junit|opentest4j|apache|hamcrest|assertj|mockito|slf4j|gradle|codehaus|springframework|hibernate))\./;
const RUNNER = /^(?:org\.junit|org\.opentest4j|junit|org\.hamcrest|org\.assertj)\./;

/** The first two parts of the packages the project's own files are in. */
export const ownPackages = (files: readonly string[]): string[] =>
	[...new Set(files.flatMap((f) => { const at = /(?:^|\/)src\/(?:main|test)\/java\/(.+)\/[^/]+\.java$/.exec(f)?.[1]; return at ? [`${at.split("/").slice(0, 2).join(".")}.`] : []; }))];

/** A run of frames: the project's own, the library call each was reached from, and how many were left out. */
function shortTrace(frames: readonly string[], own: (name: string) => boolean): string[] {
	const names = frames.map((f) => FRAME.exec(f)?.[1]);
	const mine = names.map((n) => !!n && own(n));
	// Nothing of the project in it: where it was thrown is all it says.
	const keep = mine.includes(true) ? names.map((n, i) => mine[i] || (!!n && !!mine[i + 1] && !RUNNER.test(n))) : names.map((n, i) => !!n && i < 3);
	const left = frames.filter((f, i) => !keep[i] && !MORE.test(f)).length;
	return [...frames.filter((_, i) => keep[i]), ...(left ? [`\t… ${left} library frame${left === 1 ? "" : "s"} left out`] : [])];
}

/** `files`: the project's files as far as they are known, workspace-relative. */
export function cleanOutput(command: string, output: string, files: readonly string[]): string {
	if (!TOOL.test(command)) return output;
	// The workspace's own path in front of a known file, in the tool's own lines only: errors read `src/main/…` as edits do.
	// A path the program printed is its output (a test's temp folder holds a copy of a.csv).
	const root = files.map((f) => new RegExp(`^\\[(?:ERROR|WARNING|INFO)\\] (/[^\\s:'"]+/)${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`, "m").exec(output)?.[1]).find(Boolean);
	const lines = output.split("\n").map((l) => (root && /^\[(?:ERROR|WARNING|INFO)\] /.test(l) ? l.split(root).join("") : l));
	const packages = ownPackages(files);
	const own = (name: string) => (packages.length ? packages.some((p) => name.startsWith(p)) || name.split(".").length <= 2 : !LIBRARY.test(name));
	const out: string[] = [];
	const errors: { text: string; details: string[] }[] = [];
	let tests = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (FRAME.test(line)) {
			let end = i;
			while (end < lines.length && (FRAME.test(lines[end]!) || MORE.test(lines[end]!))) end++;
			out.push(...shortTrace(lines.slice(i, end), own));
			i = end - 1;
			continue;
		}
		if (/^\[(?:INFO|ERROR|WARNING)\] Tests run: \d+/.test(line)) tests = true;
		if (ABOUT_ITSELF.test(line)) continue;
		const error = ERROR_AT.exec(line.replace(TIMES, ""))?.[1]?.trim();
		if (error) {
			const details: string[] = [];
			for (let k = i + 1; k < lines.length && DETAIL.test(lines[k]!) && !FRAME.test(lines[k]!); k++) details.push(lines[k]!.replace(/^\[ERROR\]/, "").replace(TIMES, "").trim());
			// Maven's summary lists every error again, some cut short. It goes only when all it says was said.
			const start = (whole: string, part: string) => whole === part || (part.length > 40 && whole.startsWith(part.replace(/\.{2,}$/, "")));
			if (errors.some((e) => start(e.text, error) && details.every((d) => e.details.includes(d)))) {
				i += details.length;
				continue;
			}
			errors.push({ text: error, details });
		}
		// The summary's entry for a failing test repeats its message: the lines after its first go when they stand above.
		if (/^\[ERROR\]\s{2,}[\w$.]+:\d+/.test(line)) {
			let end = i + 1;
			while (end < lines.length && !/^\[(?:ERROR|INFO|WARNING)\]/.test(lines[end]!)) end++;
			const rest = lines.slice(i + 1, end);
			if (rest.some((l) => l.trim()) && out.join("\n").includes(rest.join("\n").trimEnd())) {
				const wanted = /(?:==>\s*)?expected: <[\s\S]*> but was: <[\s\S]*>\s*$/.exec(rest.join("\n"))?.[0].trim();
				out.push(`${line.trimEnd()} … ${wanted && !wanted.includes("\n") ? wanted : "(whole message above)"}`);
				i = end - 1;
				continue;
			}
		}
		if (/^\[ERROR\] Failed to execute goal /.test(line) && ((errors.length && /Compilation failure/.test(line)) || (tests && /There are test failures/.test(line)))) continue;
		const said = line.replace(/ ?-> \[Help \d+\]$/, "");
		if (said !== "[ERROR]") out.push(said);
	}
	const text = out.join("\n").replace(/\n{3,}/g, "\n\n");
	return text.trim() ? text : output;
}
