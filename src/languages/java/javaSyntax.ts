/**
 * Syntax errors of Java text, from the JDK's own parser (vscode-free). It reads text only: nothing is compiled, no
 * types are resolved and no project code runs. Without a JDK the answer is undefined, never an error.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

export interface JavaSyntax {
	/** How many errors the parser reports. */
	count: number;
	/** The first one: its 1-based line and javac's words. */
	line?: number;
	error?: string;
}
/** One result per text, in order; undefined when there is no JDK to ask. */
export type JavaSyntaxCheck = (texts: readonly string[]) => Promise<JavaSyntax[] | undefined>;

const SOURCE = String.raw`import com.sun.source.util.JavacTask;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import javax.tools.*;

public class KronyxJavaSyntax {
  public static void main(String[] a) throws Exception {
    JavaCompiler c = ToolProvider.getSystemJavaCompiler();
    StandardJavaFileManager fm = c.getStandardFileManager(d -> {}, null, null);
    for (int i = 0; i < Integer.parseInt(a[1]); i++) {
      String text = new String(Files.readAllBytes(Paths.get(a[0], i + ".txt")), StandardCharsets.UTF_8);
      List<Diagnostic<?>> errors = new ArrayList<>();
      JavaFileObject f = new SimpleJavaFileObject(URI.create("string:///X.java"), JavaFileObject.Kind.SOURCE) {
        @Override public CharSequence getCharContent(boolean x) { return text; }
      };
      ((JavacTask) c.getTask(null, fm, d -> { if (d.getKind() == Diagnostic.Kind.ERROR) errors.add(d); }, Arrays.asList("-proc:none"), null, Arrays.asList(f))).parse();
      Diagnostic<?> first = errors.isEmpty() ? null : errors.get(0);
      System.out.println("KRONYX_SYNTAX\t" + i + "\t" + errors.size() + "\t" + (first == null ? "" : first.getLineNumber() + "\t" + first.getMessage(Locale.ENGLISH).split("\n")[0]));
    }
  }
}
`;

const run = promisify(execFile);
let compiled: Promise<string | undefined> | undefined;

/** The parser's class folder, compiled once per version of its source: a class starts in a third of the time. */
const classes = (): Promise<string | undefined> => (compiled ??= (async () => {
	const dir = path.join(tmpdir(), `kronyx-java-syntax-${createHash("sha256").update(SOURCE).digest("hex").slice(0, 12)}`);
	if (existsSync(path.join(dir, "KronyxJavaSyntax.class"))) return dir;
	try {
		mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "KronyxJavaSyntax.java");
		writeFileSync(file, SOURCE);
		await run("javac", ["-nowarn", "-d", dir, file], { timeout: 30_000 });
		return dir;
	} catch {
		return undefined;
	}
})());

export const javaSyntax: JavaSyntaxCheck = async (texts) => {
	if (!texts.length) return [];
	const cp = await classes();
	if (!cp) return undefined;
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-java-syntax-in-"));
	try {
		texts.forEach((t, i) => writeFileSync(path.join(dir, `${i}.txt`), t));
		const { stdout } = await run("java", ["-cp", cp, "KronyxJavaSyntax", dir, String(texts.length)], { encoding: "utf8", timeout: 10_000 + texts.length * 50, maxBuffer: 64 * 1024 * 1024 });
		const rows = stdout.split(/\r?\n/).filter((l) => l.startsWith("KRONYX_SYNTAX\t")).map((l) => l.split("\t"));
		if (rows.length !== texts.length) return undefined;
		return rows.map((r) => ({ count: Number(r[2]), ...(Number(r[3]) > 0 ? { line: Number(r[3]), error: r[4] ?? "" } : {}) }));
	} catch {
		return undefined;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};
