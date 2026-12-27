/**
 * A test that starts the program as a process of its own and never reads what it prints (vscode-free). `System.setOut` in
 * the test catches nothing of it, so every assertion about the output fails with "expected: <true> but was: <false>",
 * whatever the program does (nemotron adv-focus-r5 T45-T50: six of six tests red, and the program rewritten for it).
 */
export function unreadProcessOutput(source: string): string | undefined {
	if (!/\bProcessBuilder\b|\bgetRuntime\(\)\s*\.\s*exec\s*\(/.test(source) || /\bgetInputStream\s*\(|\binputReader\s*\(|\binheritIO\s*\(|\bredirectOutput\s*\(/.test(source)) return undefined;
	const lines = source.split("\n");
	const at = lines.findIndex((l) => /\bProcess\s+\w+\s*=/.test(l));
	const name = /\bProcess\s+(\w+)\s*=/.exec(lines[at] ?? "")?.[1];
	if (!name) return undefined;
	const caught = /\bSystem\.setOut\s*\(/.test(source) ? " `System.setOut` catches only what this JVM prints, not what another process does." : "";
	return `line ${at + 1} starts the program as another process and nothing reads what it prints, so the output these tests check is always empty.${caught} Read it before \`waitFor()\`: \`String stdout = new String(${name}.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);\``;
}
