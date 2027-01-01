/** React under Vitest: a failing test is followed through the component, and TypeScript's own corrections are tried. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { failedTests } from "../../src/context/ingest/testFailures";
import { languageOf, settledHints } from "../../src/languages";
import { vitestOptions } from "../../src/languages/node/follow";
import { testSummary } from "../../src/languages/testSummary";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const project = (files: Record<string, string>): string => {
	const root = mkdtempSync(path.join(tmpdir(), "react-"));
	roots.push(root);
	for (const [f, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), t); }
	symlinkSync(path.join(import.meta.dirname, "../../node_modules"), path.join(root, "node_modules"));
	return root;
};
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:VITEST|NODE_OPTIONS|NODE_ENV|TEST|MODE|PROD|DEV|SSR|BASE_URL)/.test(k)));
const sh = (root: string, command: string) => {
	const r = spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8", env });
	return { code: r.status, output: testSummary(`${r.stdout}${r.stderr}`, { root, since: Date.now() - 20_000 }) };
};

it("a failing component test is followed: props, state, what a list was after each step, and no module code", async () => {
	const root = project({
		"package.json": '{"type": "module", "scripts": {"test": "vitest run --environment jsdom"}}',
		"tsconfig.json": '{"compilerOptions": {"jsx": "react-jsx", "strict": true, "module": "ESNext", "moduleResolution": "bundler", "target": "ES2022"}}',
		"src/size.ts": 'export const SHORT = 3;\nexport function long(w: string): boolean {\n  return w.length > SHORT;\n}\n',
		"src/Words.tsx": 'import { useState } from "react";\nimport { long } from "./size";\n\nexport function Words({ words }: { words: string[] }) {\n  const [all, setAll] = useState(true);\n  const shown = all ? words : words.filter((w) => !long(w));\n  return (\n    <div>\n      <button onClick={() => setAll(false)}>Long only</button>\n      <p>{shown.join(",")}</p>\n    </div>\n  );\n}\n',
		"src/Words.test.tsx": 'import { fireEvent, render, screen } from "@testing-library/react";\nimport { expect, it } from "vitest";\nimport { Words } from "./Words";\n\nit("shows the long ones", () => {\n  const { container } = render(<Words words={["ab", "abcd"]} />);\n  fireEvent.click(screen.getByText("Long only"));\n  expect(container.querySelector("p")!.textContent).toBe("abcd");\n});\n',
	});
	const red = sh(root, "npm test");
	const f = failedTests(red.output)[0]!;
	expect(f).toMatchObject({ line: 8 });
	expect(f.name).toMatch(/shows.the.long.ones/);
	const plan = await languageOf("x.tsx")!.tests!.follow!(root, "npm test", { path: "src/Words.test.tsx", name: f.name, line: f.line });
	expect(sh(root, plan!.command).code).toBe(red.code);
	const text = plan!.read()!.text;
	expect(text).toMatch(/Words\(words = \[ 'ab', 'abcd' \]\)/);
	expect(text).toMatch(/long\(w = 'abcd'\) returned true/);
	expect(text).toMatch(/shown = \[ 'ab' \]/);
	expect(text).not.toMatch(/__vi|dispatchSetState/);
}, 90_000);

it("an error thrown inside React, printed without a line of the test, is followed too", async () => {
	const root = project({
		"package.json": '{"type": "module", "scripts": {"test": "vitest run --environment jsdom"}}',
		"tsconfig.json": '{"compilerOptions": {"jsx": "react-jsx"}}',
		"src/Card.tsx": 'export function Card({ owner }: { owner: { name: string } }) {\n  const label = owner;\n  return <p>{label as never}</p>;\n}\n',
		"src/Card.test.tsx": 'import { render } from "@testing-library/react";\nimport { it } from "vitest";\nimport { Card } from "./Card";\n\nit("shows the owner", () => {\n  render(<Card owner={{ name: "Ann" }} />);\n});\n',
	});
	const red = sh(root, "npm test");
	const f = failedTests(red.output)[0]!;
	const plan = await languageOf("x.tsx")!.tests!.follow!(root, "npm test", { path: "src/Card.test.tsx", name: f.name, line: f.line });
	expect(sh(root, plan!.command).code).toBe(red.code);
	expect(plan!.read()!.text).toMatch(/label = \{ name: 'Ann' \}/);
}, 90_000);

it("the follower keeps the options the project starts Vitest with", () => {
	expect(vitestOptions("vitest run --environment jsdom --config=ci.ts")).toBe(" --environment jsdom --config=ci.ts");
	expect(vitestOptions('npx vitest run src/a.test.ts -t "one two" --reporter=dot --globals 2>&1 | tail -5')).toBe(" --globals");
	expect(vitestOptions("npx vitest")).toBe("");
});

describe("TypeScript's own corrections", () => {
	const fixed = async (text: string) => {
		const root = project({
			"package.json": '{"type": "module"}',
			"tsconfig.json": '{"compilerOptions": {"target": "ES2022", "module": "NodeNext", "strict": true, "noEmit": true, "types": []}, "include": ["src"]}',
			"src/money.ts": "export class Ledger { total(): number { return 1; } }\nexport async function load(id: string): Promise<{ cents: number }> { return { cents: id.length }; }\n",
			"src/a.ts": text,
		});
		const out = sh(root, "npx tsc -p .").output;
		const read = (p: string) => { try { return readFileSync(path.join(root, p), "utf8"); } catch { return undefined; } };
		const files = ["src/a.ts", "src/money.ts"];
		const hints = await languageOf("a.ts")!.build!.hintsIn!(root, out, read, 6, files, []);
		return (await settledHints(root, out, hints, read, files)).hints;
	};
	it("a missing import and a misspelt method are compiled before they are said", async () => {
		const a = await fixed("export function f(): number { return new Ledger().total(); }\n");
		expect(a[0]!.fix).toContain('import { Ledger } from "./money.js"');
		const b = await fixed('import { Ledger } from "./money.js";\nexport const a = new Ledger().totl();\n');
		expect(b[0]).toMatchObject({ basis: "compiled" });
		expect(b[0]!.fix).toContain("new Ledger().total()");
	}, 90_000);
	it("a promise that is used as its value is waited for", async () => {
		const h = await fixed('import { load } from "./money.js";\nexport async function g(): Promise<number> {\n  const m = load("x");\n  return m.cents;\n}\n');
		expect(h[0]!.fix).toContain("await");
		expect(h[0]!.basis).toBe("compiled");
	}, 90_000);
});
