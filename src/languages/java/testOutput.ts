/**
 * A test that starts the program as a process of its own and never reads what it prints (vscode-free). `System.setOut` in
 * the test catches nothing of it, so every assertion about the output fails with "expected: <true> but was: <false>",
 * whatever the program does (nemotron adv-focus-r5 T45-T50: six of six tests red, and the program rewritten for it).
 *
 * Read per test, over the methods it calls: in adv-focus-r34 T39 a second helper that did read the output was added and
 * called by nobody, and the file as a whole then looked right while all seven tests still used the first one.
 */
import { methodsOf, stripComments } from "./javaSource";

const STARTS = /\bProcessBuilder\b|\bgetRuntime\(\)\s*\.\s*exec\s*\(/;
const READS = /\bgetInputStream\s*\(|\binputReader\s*\(|\bredirectOutput\s*\((?!\s*(?:ProcessBuilder\s*\.\s*)?(?:Redirect\s*\.\s*)?(?:INHERIT|DISCARD)\b)/;
/** The output goes to the terminal: right for a test of the exit code, and nothing a test can look at. */
const PASSED_ON = /\binheritIO\s*\(|\bINHERIT\b/;
const LOOKS = /\bByteArrayOutputStream\b|\bSystem\.setOut\s*\(|\b(?:std)?(?:out|err)(?:put)?\w*\s*(?:\(\s*\))?\s*\.\s*(?:contains|lines|split|trim|isEmpty|startsWith)\b/i;
/** Everything is read, and then as much of it kept as is still to come: nothing (nemotron adv-focus-r42 T55-T57). */
const KEEPS_NONE = /(\w+\.get(?:Input|Error)Stream\(\))\s*\.\s*readAllBytes\(\)\s*,\s*0\s*,\s*\1\s*\.\s*available\(\)/;

/** `failing`: the test run's output, which names the tests to look at. Without it, or when it names none, all of them. */
export function unreadProcessOutput(source: string, failing?: string): string | undefined {
	const code = stripComments(source);
	if (!STARTS.test(code)) return undefined;
	const methods = methodsOf(code);
	const tests = methods.filter((m) => m.test && !m.skipped);
	const named = failing ? tests.filter((t) => new RegExp(`\\b${t.name}\\b`).test(failing)) : [];
	const reach = (body: string): string => {
		const seen = new Set<string>();
		const texts = [body];
		for (let i = 0; i < texts.length; i++) for (const m of methods) {
			if (m.test || seen.has(m.name) || !new RegExp(`(?<![.\\w])(?:this\\.)?${m.name}\\s*\\(`).test(texts[i]!)) continue;
			seen.add(m.name);
			texts.push(m.body);
		}
		return texts.join("\n");
	};
	const look = (named.length ? named : tests).map((t) => reach(t.body)).filter((t) => STARTS.test(t));
	const none = look.map((t) => KEEPS_NONE.exec(t)).find(Boolean);
	if (none) {
		const n = source.split("\n").findIndex((l) => l.includes(none[0]));
		return `line ${n + 1} reads the program's whole output and keeps none of it: once \`readAllBytes()\` has read the stream, \`available()\` is 0, so 0 bytes are written and these tests see empty text. Keep all of it: \`${none[1]}.readAllBytes()\` with nothing after it.`;
	}
	const blind = look.find((t) => !READS.test(t) && (!PASSED_ON.test(t) || LOOKS.test(t)));
	// A file whose tests cannot be told apart is judged as a whole.
	if (tests.length ? !blind : READS.test(code)) return undefined;
	const scope = tests.length ? blind! : code;
	const process = /\bProcess\s+(\w+)\s*=[^;]*;/.exec(scope);
	if (!process) return undefined;
	const lines = source.split("\n");
	const holder = methods.find((m) => m.body.includes(process[0]) && scope.includes(m.body));
	const from = holder ? Math.max(0, lines.findIndex((l) => new RegExp(`\\b${holder.name}\\s*\\([^;]*$`).test(l))) : 0;
	const at = lines.findIndex((l, i) => i >= from && new RegExp(`\\bProcess\\s+${process[1]}\\s*=`).test(l));
	if (at < 0) return undefined;
	const sent = PASSED_ON.test(scope) ? " `inheritIO()` sends it to the terminal, where no test can read it: take that call out." : "";
	const caught = /\bSystem\.setOut\s*\(/.test(scope) ? " `System.setOut` catches only what this JVM prints, not what another process does." : "";
	// Another helper of the file reads it, and none of these tests call it.
	const reader = methods.find((m) => !m.test && STARTS.test(reach(m.body)) && READS.test(reach(m.body)) && !scope.includes(m.body));
	const other = reader && holder ? ` \`${reader.name}\` does read it, but these tests call \`${holder.name}\`.` : "";
	return `line ${at + 1} starts the program as another process and nothing reads what it prints, so the output these tests check is always empty.${sent}${caught}${other} Read it before \`waitFor()\`: \`String stdout = new String(${process[1]}.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);\``;
}
