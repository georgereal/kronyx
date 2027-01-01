/**
 * Every error javac can give for ordinary code, and what the harness says about it (PLAN-029 step 1).
 *
 *   npm run message-score                  every sample
 *   npm run message-score -- --only=enum   samples whose key contains the text, with the whole hint
 *   npm run message-score -- --save        keep the result as the baseline (eval/faults/messages.json)
 *
 * Each has one owner (PLAN-030). harness: the harness makes the correction itself. edit: the exact edit is given and the
 * model takes it or not, since it may change what the program does. model: what is right depends on what the program is
 * for, so the message says what Java wants. The first two are applied here and compiled.
 * none: javac's message only (the request then says there is no hint). wrong: a correction that leaves the error or adds one.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { certainEdit, importsOf } from "../src/harness/tools/certainEdit";
import { buildHintsIn, languageOf } from "../src/languages";
import { NOT_ORDINARY, NO_SAMPLE, SAMPLES } from "./faults/javacMessages";

const HELPER = `import javax.tools.*; import java.util.*; import java.nio.file.*;
public class Msgs { public static void main(String[] a) throws Exception {
 if (a[0].equals("keys")) { for (String k : new TreeSet<>(((ResourceBundle) Class.forName("com.sun.tools.javac.resources.compiler").getDeclaredConstructor().newInstance()).keySet())) if (k.startsWith("compiler.err.")) System.out.println(k.substring(13)); return; }
 var c = ToolProvider.getSystemJavaCompiler();
 for (String root : a) { var d = new DiagnosticCollector<JavaFileObject>(); var fm = c.getStandardFileManager(d, null, null);
  c.getTask(null, fm, d, List.of("-nowarn", "-proc:none", "-d", root), null, fm.getJavaFileObjects(Path.of(root, "src/A.java"))).call();
  System.out.println("@@" + root);
  for (var x : d.getDiagnostics()) if (x.getKind() == Diagnostic.Kind.ERROR) System.out.println(x.getCode().replace("compiler.err.", "") + "\\t" + x.getLineNumber() + "\\t" + x.getColumnNumber() + "\\t" + Base64.getEncoder().encodeToString(x.getMessage(Locale.ENGLISH).getBytes("UTF-8"))); } } }`;

interface Err { key: string; line: number; col: number; text: string }
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

async function main(): Promise<void> {
	const base = mkdtempSync(path.join(tmpdir(), "messages-"));
	try {
		writeFileSync(path.join(base, "Msgs.java"), HELPER);
		execFileSync("javac", ["-nowarn", "-d", base, path.join(base, "Msgs.java")]);
		const java = (args: string[]) => execFileSync("java", ["--add-exports", "jdk.compiler/com.sun.tools.javac.resources=ALL-UNNAMED", "--add-opens", "jdk.compiler/com.sun.tools.javac.resources=ALL-UNNAMED", "-cp", base, "Msgs", ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
		const compile = (roots: string[]): Map<string, Err[]> => {
			const out = new Map<string, Err[]>();
			for (const part of java(roots).split("@@").slice(1)) {
				const [root, ...rows] = part.split("\n").filter(Boolean);
				out.set(root!, rows.map((r) => { const [key, line, col, text] = r.split("\t"); return { key: key!, line: Number(line), col: Number(col), text: Buffer.from(text ?? "", "base64").toString("utf8") }; }));
			}
			return out;
		};
		const keyOf = (name: string) => name.replace(/#\w+$/, "");
		const sampled = new Set(Object.keys(SAMPLES).map(keyOf));
		const unplaced = java(["keys"]).split("\n").filter(Boolean).filter((k) => !sampled.has(k) && !NO_SAMPLE.has(k) && !NOT_ORDINARY.some((g) => g.keys.test(k)));
		const only = arg("only");
		const names = Object.keys(SAMPLES).filter((n) => !only || only.split(",").some((o) => n.includes(o)));
		const rootOf = new Map(names.map((n, i) => { const r = path.join(base, `s${i}`); mkdirSync(path.join(r, "src"), { recursive: true }); writeFileSync(path.join(r, "src/A.java"), SAMPLES[n]!); return [n, r]; }));
		const errors = compile([...rootOf.values()]);
		const results: Array<{ name: string; verdict: string; text: string }> = [];
		const queue = [...names];
		const applied: Array<{ name: string; root: string; before: Err[]; fix: string; by: string }> = [];
		await Promise.all(Array.from({ length: 4 }, async () => {
			for (let name = queue.shift(); name; name = queue.shift()) {
				const root = rootOf.get(name)!;
				const errs = errors.get(root)!;
				const wanted = errs.find((e) => e.key === keyOf(name!)) ;
				if (!wanted) { results.push({ name, verdict: "no-sample", text: errs.map((e) => `${e.key} ${e.line}`).join(", ") || "it compiles" }); continue; }
				const output = `[ERROR] COMPILATION ERROR : \n${errs.map((e) => `[ERROR] ${path.join(root, "src/A.java")}:[${e.line},${e.col}] ${e.text}`).join("\n")}\n`;
				const hints = await buildHintsIn(root, output, (f) => { const p = path.isAbsolute(f) ? f : path.join(root, f); return existsSync(p) ? readFileSync(p, "utf8") : undefined; }, 6, ["src/A.java"]);
				const hint = hints.find((h) => h.line === wanted.line || h.also?.includes(wanted.line)) ?? hints[0];
				const text = hint ? hint.fix : wanted.text.split("\n")[0]!;
				if (!hint) { results.push({ name, verdict: "none", text }); continue; }
				const read = (f: string) => { const q = path.join(root, f); return existsSync(q) ? readFileSync(q, "utf8") : undefined; };
				// What the harness does with it on its own: an import, the edit a hint spells out, or a repair of the whole text.
				const own = importsOf(hint.fix).reduce<string | undefined>((t, i) => languageOf("A.java")!.addImport!(t ?? SAMPLES[name!]!, i), undefined);
				const certain = certainEdit(hint.fix);
				const repair = certain || own ? undefined : languageOf("A.java")!.build!.repair!(hint, read, ["src/A.java"]);
				const shown = /The harness compiled it|Each of these takes the error away/.test(hint.fix);
				const edit = certain ?? (() => { const m = /(?:[Cc]hange line (\d+) to|[Ll]ine (\d+) becomes|[Rr]eplace the line with:?) `([^`]+)`/.exec(hint.fix); const n = m && Number(m[1] ?? m[2] ?? hint.line); const gone = /[Dd]elete (?:that )?lines? ?(\d*)[:. ]/.exec(hint.fix); return m ? { start: n!, end: n!, text: m[3]! } : gone ? { start: Number(gone[1] || hint.line), end: Number(gone[1] || hint.line), text: "" } : undefined; })();
				if (!own && !repair && !certain && shown) { results.push({ name, verdict: "edit", text }); continue; }
				if (!own && !repair && !edit) { results.push({ name, verdict: "model", text }); continue; }
				const fixed = `${root}x`;
				mkdirSync(path.join(fixed, "src"), { recursive: true });
				const lines = SAMPLES[name]!.split("\n");
				if (edit) lines.splice(edit.start - 1, edit.end - edit.start + 1, ...(edit.text ? edit.text.split("\n") : []));
				writeFileSync(path.join(fixed, "src/A.java"), own ?? repair?.text ?? lines.join("\n"));
				applied.push({ name, root: fixed, before: errs, fix: repair ? `${repair.said}. ${text}` : text, by: own || repair || certain ? "harness" : "edit" });
			}
		}));
		const after = applied.length ? compile(applied.map((a) => a.root)) : new Map<string, Err[]>();
		for (const a of applied) results.push({ name: a.name, verdict: after.get(a.root)!.length < a.before.length ? a.by : "wrong", text: `${a.fix}${after.get(a.root)!.length ? ` [left: ${after.get(a.root)!.map((e) => `${e.line} ${e.key}`).join(", ")}]` : ""}` });
		results.sort((x, y) => x.verdict.localeCompare(y.verdict) || x.name.localeCompare(y.name));
		const file = path.resolve("eval/faults/messages.json");
		const was: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
		console.log(`${results.length} samples — ${["harness", "edit", "model", "none", "wrong", "no-sample"].map((v) => `${v} ${results.filter((r) => r.verdict === v).length}`).join(", ")}`);
		if (unplaced.length) console.log(`javac messages in neither half: ${unplaced.join(", ")}`);
		for (const r of results) if (only || !/^(?:harness|edit|model)$/.test(r.verdict) || (was[r.name] && was[r.name] !== r.verdict)) console.log(`${r.verdict.padEnd(9)} ${r.name}${was[r.name] && was[r.name] !== r.verdict ? ` (was ${was[r.name]})` : ""}: ${only ? r.text : r.text.slice(0, 170)}`);
		if (process.argv.includes("--save") && !only) writeFileSync(file, `${JSON.stringify(Object.fromEntries(results.map((r) => [r.name, r.verdict]).sort((x, y) => x[0]!.localeCompare(y[0]!))), null, 1)}\n`);
	} finally { rmSync(base, { recursive: true, force: true }); }
}
void main().catch((e) => { console.error(e); process.exit(1); });
