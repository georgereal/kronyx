/** Compiles the project's sources with some of them changed, in memory and as often as asked (vscode-free): one JVM for all of
 *  a build's rounds. It answers in javac's own words, so the same rules read it. Nothing on disk is touched. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import type { CheckSession } from "../types";
import { helperClasses } from "./helperClasses";

const SOURCE = String.raw`import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import javax.tools.*;
import com.sun.source.util.JavacTask;

public class KronyxOverlay {
    static class Text extends SimpleJavaFileObject {
        final String name, text;
        Text(String name, String text) { super(URI.create("string:///" + name.replace(' ', '_')), Kind.SOURCE); this.name = name; this.text = text; }
        @Override public String getName() { return name; }
        @Override public CharSequence getCharContent(boolean x) { return text; }
        @Override public boolean isNameCompatible(String simple, Kind kind) { return name.endsWith("/" + simple + kind.extension) || name.equals(simple + kind.extension); }
    }
    public static void main(String[] a) throws Exception {
        PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8");
        System.setOut(System.err);
        Locale.setDefault(Locale.ENGLISH);
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        StandardJavaFileManager files = javac.getStandardFileManager(d -> { }, Locale.ENGLISH, StandardCharsets.UTF_8);
        List<String> options = List.of("-proc:none", "-nowarn", "-Xmaxerrs", "200", "-cp", a[0]);
        Map<String, String> disk = new LinkedHashMap<>();
        for (int i = 2; i < a.length; i++) disk.put(a[i], Files.readString(Path.of(a[1], a[i])).replace("\r\n", "\n"));
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        Map<String, String> now = new LinkedHashMap<>(disk);
        for (String line; (line = in.readLine()) != null; ) {
            if (!line.isEmpty()) { String[] c = line.split("\t", 2); now.put(new String(Base64.getDecoder().decode(c[0]), StandardCharsets.UTF_8), new String(Base64.getDecoder().decode(c[1]), StandardCharsets.UTF_8)); continue; }
            List<Text> units = new ArrayList<>();
            now.forEach((n, t) -> units.add(new Text(n, t)));
            // Its own writer, not a listener: only there javac shortens names the way a build prints them.
            StringWriter said = new StringWriter();
            JavacTask task = (JavacTask) javac.getTask(said, files, null, options, null, units);
            // A build stops at the syntax errors, so this does too.
            try { task.parse(); if (said.getBuffer().length() == 0) task.analyze(); } catch (Throwable e) { out.println("!"); return; }
            out.println(Base64.getEncoder().encodeToString(said.toString().getBytes(StandardCharsets.UTF_8)) + ".");
            now = new LinkedHashMap<>(disk);
        }
    }
}
`;

const classes = helperClasses("overlay", { "KronyxOverlay.java": SOURCE }, ["KronyxOverlay.class"]);
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const ANSWER_MS = 20_000;

export async function javaSession(root: string, sources: readonly string[], classpath: string, hints: CheckSession["hints"]): Promise<CheckSession | undefined> {
	const files = [...new Set(sources)].filter((f) => f.endsWith(".java") && !path.isAbsolute(f) && existsSync(path.join(root, f)));
	const dir = files.length && files.length <= 400 ? await classes() : undefined;
	if (!dir) return undefined;
	const child = spawn("java", ["-cp", dir, "KronyxOverlay", classpath || ".", root, ...files], { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
	let text = "";
	let over = false;
	let wake: (() => void) | undefined;
	const end = () => { over = true; wake?.(); };
	child.stdout.setEncoding("utf8").on("data", (d: string) => { text += d; if (text.includes("\n")) wake?.(); });
	child.stdin.on("error", () => undefined);
	child.on("error", end).on("close", end);
	return {
		files,
		hints,
		// On the package's own line, so that every other line keeps its number.
		withImports: (t, imports) => (/^\s*package [^;]+;/m.test(t) ? t.replace(/^\s*package [^;]+;/m, (p) => `${p} ${imports.join(" ")}`) : `${imports.join(" ")} ${t}`),
		errors: async (changed) => {
			if (over) return undefined;
			child.stdin.write(`${[...changed].map(([p, t]) => `${b64(p)}\t${b64(t)}\n`).join("")}\n`);
			if (!text.includes("\n")) await new Promise<void>((done) => { const t = setTimeout(end, ANSWER_MS); wake = () => { clearTimeout(t); wake = undefined; done(); }; });
			const line = text.split("\n")[0]!;
			text = text.slice(line.length + 1);
			return line.endsWith(".") ? Buffer.from(line.slice(0, -1), "base64").toString("utf8") : undefined;
		},
		close: () => { child.kill("SIGKILL"); },
	};
}
