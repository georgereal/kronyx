/**
 * What the program a test starts was given and printed (vscode-free). One failing test runs again with a small agent in
 * every JVM it starts; the program's own JVM writes down its arguments, the text of the files they name and what it prints
 * on each stream, and prints it as before. Nothing is read from the test's text, so it holds for any way of starting it.
 *
 * nemotron adv-focus-r40 T64-T78: a test counted three lines and never said which, another handed a `.csv` file to a check
 * of an unknown extension. Both assertions said only "expected: <2> but was: <3>" and "expected: <true> but was: <false>".
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Tool } from "../engine/tools";
import type { StartedProgram } from "../types";
import { RULE_FILES } from "./rules";

const SOURCE = String.raw`import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

public class KronyxRecord {
    static String b64(byte[] b) { return Base64.getEncoder().encodeToString(b); }
    static String b64(String s) { return b64(s.getBytes(StandardCharsets.UTF_8)); }
    static synchronized void put(Path file, String line) {
        try { Files.writeString(file, line + "\n", StandardOpenOption.CREATE, StandardOpenOption.APPEND); } catch (IOException e) { }
    }
    static PrintStream tee(PrintStream to, Path file, String tag) {
        return new PrintStream(new OutputStream() {
            @Override public void write(int b) { write(new byte[] { (byte) b }, 0, 1); }
            @Override public void write(byte[] b, int off, int len) { to.write(b, off, len); to.flush(); put(file, tag + "\t" + b64(Arrays.copyOfRange(b, off, off + len))); }
            @Override public void flush() { to.flush(); }
        }, true);
    }
    public static void premain(String given) {
        try {
            int cut = given.indexOf('|');
            String program = given.substring(0, cut);
            String command = System.getProperty("sun.java.command", "");
            if (!command.equals(program) && !command.startsWith(program + " ")) return;
            List<String> args = new ArrayList<>();
            String[] all = ProcessHandle.current().info().arguments().orElse(null);
            int at = all == null ? -1 : Arrays.asList(all).indexOf(program);
            if (at >= 0) args.addAll(Arrays.asList(all).subList(at + 1, all.length));
            else if (command.length() > program.length()) args.addAll(Arrays.asList(command.substring(program.length() + 1).split(" ")));
            Path file = Paths.get(given.substring(cut + 1), String.format("%020d-%d.txt", System.currentTimeMillis(), ProcessHandle.current().pid()));
            put(file, "P");
            for (String a : args) {
                put(file, "A\t" + b64(a));
                try {
                    Path p = Paths.get(a);
                    if (Files.isRegularFile(p) && Files.size(p) <= 4000) put(file, "F\t" + b64(a) + "\t" + b64(Files.readAllBytes(p)));
                } catch (Exception e) { }
            }
            System.setOut(tee(System.out, file, "O"));
            System.setErr(tee(System.err, file, "E"));
        } catch (Throwable t) { }
    }
}
`;

let built: Promise<string | undefined> | undefined;
const agent = (): Promise<string | undefined> => (built ??= (async () => {
	const dir = path.join(tmpdir(), `kronyx-java-record-${createHash("sha256").update(`${SOURCE}11`).digest("hex").slice(0, 12)}`);
	const jar = path.join(dir, "record.jar");
	if (existsSync(jar)) return jar;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "KronyxRecord.java"), SOURCE);
		writeFileSync(path.join(dir, "manifest.txt"), "Premain-Class: KronyxRecord\n");
		await promisify(execFile)("javac", ["-nowarn", "--release", "11", "-d", dir, "KronyxRecord.java"], { cwd: dir, timeout: 30_000 });
		await promisify(execFile)("bash", ["-c", "jar cfm record.jar manifest.txt KronyxRecord*.class"], { cwd: dir, timeout: 30_000 });
		return existsSync(jar) ? jar : undefined;
	} catch {
		return undefined;
	}
})());

const BUILD_TOOLS = [RULE_FILES.maven.tool, RULE_FILES.gradle.tool] as unknown as readonly Tool[];

/** The command that runs one test again with the record on, and what reads it. Undefined for a build tool it cannot limit to
 *  one test, or without a JDK. `read` also removes the record. */
export async function recordTest(command: string, program: string, test: { cls: string; name: string }): Promise<{ command: string; read(): StartedProgram[] } | undefined> {
	const calls = command.split(/&&|;|\|/).map((s) => s.trim());
	const found = BUILD_TOOLS.flatMap((tool) => calls.filter((s) => tool.programs.some((p) => new RegExp(`^(?:\\S*/)?${p}\\s`).test(s)) && tool.commands?.some((c) => c.scope === "tests" && c.goal && new RegExp(`\\s${c.goal}(?:\\s|$)`).test(s))).map((call) => ({ tool, call })))[0];
	if (!found?.tool.testOne || !/^[\w$]+$/.test(test.cls) || !/^[\w$]+$/.test(test.name)) return undefined;
	const jar = await agent();
	if (!jar) return undefined;
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-record-"));
	const one = found.tool.testOne.replaceAll("{run}", /^\S+/.exec(found.call)![0]).replace("{class}", test.cls).replace("{test}", test.name);
	return {
		command: `JAVA_TOOL_OPTIONS='-javaagent:${jar}=${program}|${dir}' ${one}`,
		read: () => {
			try {
				return readdirSync(dir).sort().map((f) => readRecord(readFileSync(path.join(dir, f), "utf8")));
			} catch {
				return [];
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	};
}

export function readRecord(text: string): StartedProgram {
	const bytes = (s: string | undefined) => Buffer.from(s ?? "", "base64");
	const out: StartedProgram = { args: [], files: [], stdout: "", stderr: "" };
	const streams: Record<"O" | "E", Buffer[]> = { O: [], E: [] };
	for (const l of text.split("\n")) {
		const [tag, a, b] = l.split("\t");
		if (tag === "A") out.args.push(bytes(a).toString("utf8"));
		else if (tag === "F") out.files.push({ name: bytes(a).toString("utf8"), text: bytes(b).toString("utf8") });
		else if (tag === "O" || tag === "E") streams[tag].push(bytes(a));
	}
	return { ...out, stdout: Buffer.concat(streams.O).toString("utf8"), stderr: Buffer.concat(streams.E).toString("utf8") };
}
