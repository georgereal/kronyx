/**
 * Where a run gave up, and what its variables held there (vscode-free). The program runs once more under the JDK's own
 * debugger interface, with a stop at each line that prints the message it ended with or calls `System.exit`; the last
 * stop reached is the answer. A weak model has only the printed text to reason from, and guessed for 20 to 30 turns at
 * what one look at the values shows (nemotron adv-focus-r10 T10-T42: `path = "--sort=size"`, an option taken for an
 * input file; adv-focus-r9 T14-T28: `ext = "csv"` where the code tests for ".csv").
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { StopPlan, StopValues } from "../types";

const SOURCE = String.raw`import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;
import java.util.*;

public class KronyxStop {
    static String show(Value v, int depth) {
        if (v == null) return "null";
        if (v instanceof StringReference s) { String t = s.value(); return "\"" + (t.length() > 80 ? t.substring(0, 77) + "..." : t).replace("\n", "\\n").replace("\r", "\\r") + "\""; }
        if (v instanceof CharValue c) return "'" + c.value() + "'";
        if (v instanceof PrimitiveValue) return v.toString();
        if (v instanceof ArrayReference a) {
            List<String> out = new ArrayList<>();
            for (int i = 0; i < Math.min(a.length(), 6); i++) out.add(show(a.getValue(i), depth + 1));
            return "[" + String.join(", ", out) + (a.length() > 6 ? ", ... " + a.length() + " in all" : "") + "]";
        }
        if (v instanceof ObjectReference o) {
            String type = o.referenceType().name();
            Field size = o.referenceType().fieldByName("size");
            if (type.startsWith("java.util.") && size != null && o.getValue(size) instanceof IntegerValue n) {
                String first = "";
                Field data = o.referenceType().fieldByName("elementData");
                if (n.value() > 0 && depth == 0 && data != null && o.getValue(data) instanceof ArrayReference a) first = ", the first is " + show(a.getValue(0), 1);
                return n.value() == 0 ? "empty" : n.value() + (n.value() == 1 ? " element" : " elements") + first;
            }
            if (type.startsWith("java.") || type.startsWith("jdk.") || type.startsWith("sun.")) return null;
            if (depth > 1) return null;
            List<String> out = new ArrayList<>();
            for (Field f : o.referenceType().visibleFields()) {
                if (f.isStatic() || out.size() >= 6) continue;
                String x = show(o.getValue(f), depth + 1);
                if (x != null) out.add(f.name() + "=" + x);
            }
            return type.substring(type.lastIndexOf('.') + 1).replace('$', '.') + "{" + String.join(", ", out) + "}";
        }
        return null;
    }

    public static void main(String[] a) throws Exception {
        String cp = a[0], main = a[1], args = a[2];
        List<Integer> lines = new ArrayList<>();
        for (String s : a[3].split(",")) lines.add(Integer.parseInt(s));
        LaunchingConnector c = Bootstrap.virtualMachineManager().defaultConnector();
        Map<String, Connector.Argument> env = c.defaultArguments();
        env.get("main").setValue(main + (args.isEmpty() ? "" : " " + args));
        env.get("options").setValue("-cp \"" + cp + "\"");
        VirtualMachine vm = c.launch(env);
        Thread stop = new Thread(() -> { try { Thread.sleep(12000); vm.process().destroyForcibly(); } catch (Exception e) { } });
        stop.setDaemon(true); stop.start();
        for (var in : List.of(vm.process().getInputStream(), vm.process().getErrorStream())) { Thread t = new Thread(() -> { try { in.transferTo(java.io.OutputStream.nullOutputStream()); } catch (Exception e) { } }); t.setDaemon(true); t.start(); }
        ClassPrepareRequest r = vm.eventRequestManager().createClassPrepareRequest();
        r.addClassFilter(main); r.enable();
        String last = null;
        try {
            for (boolean on = true; on; ) {
                EventSet set = vm.eventQueue().remove();
                for (Event e : set) {
                    if (e instanceof ClassPrepareEvent p) {
                        for (int n : lines) for (Location l : p.referenceType().locationsOfLine(n)) { vm.eventRequestManager().createBreakpointRequest(l).enable(); break; }
                    } else if (e instanceof BreakpointEvent b) {
                        StackFrame f = b.thread().frame(0);
                        StringBuilder s = new StringBuilder("KRONYX_STOP\t" + b.location().lineNumber() + "\t" + b.location().method().name() + "\n");
                        for (LocalVariable v : f.visibleVariables()) { String x = show(f.getValue(v), 0); if (x != null) s.append("KRONYX_VAR\t").append(v.name()).append("\t").append(x).append("\n"); }
                        last = s.toString();
                    } else if (e instanceof VMDeathEvent || e instanceof VMDisconnectEvent) on = false;
                }
                set.resume();
            }
        } catch (VMDisconnectedException e) { }
        if (last != null) System.out.print(last);
        System.exit(0);
    }
}
`;

let compiled: Promise<string | undefined> | undefined;

const classes = (): Promise<string | undefined> => (compiled ??= (async () => {
	const dir = path.join(tmpdir(), `kronyx-java-stop-${createHash("sha256").update(SOURCE).digest("hex").slice(0, 12)}`);
	if (existsSync(path.join(dir, "KronyxStop.class"))) return dir;
	try {
		mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "KronyxStop.java");
		writeFileSync(file, SOURCE);
		await promisify(execFile)("javac", ["-nowarn", "-d", dir, file], { timeout: 30_000 });
		return dir;
	} catch {
		return undefined;
	}
})());

/** The lines a run that ended with `output` can have given up on: a message whose fixed text it printed, and every exit. */
export function givingUpLines(text: string, output: string): number[] {
	return text.split("\n").flatMap((l, i) => {
		if (/^\s*(?:\/\/|\*)/.test(l)) return [];
		if (/\bSystem\s*\.\s*exit\s*\(/.test(l)) return [i + 1];
		if (!/\bSystem\s*\.\s*err\b|\bthrow\s+new\b/.test(l)) return [];
		const said = [...l.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.split(/%[\d.]*[a-z]|\\n/)[0]!.trim()).filter((t) => t.length >= 6);
		return said.some((t) => output.includes(t)) ? [i + 1] : [];
	});
}

/** The command that runs a failing `java … Main args` again and stops where it gave up. Undefined when the command or
 *  the source gives nothing to stop at. */
export async function stopPlan(command: string, text: string, output: string): Promise<StopPlan | undefined> {
	const run = /(?:^|&&)\s*java\s+-(?:cp|classpath)\s+("[^"]+"|\S+)\s+([A-Za-z_][\w.]*)((?:\s+[\w./=:,+-]+)*)\s*(?:2>&1)?\s*$/.exec(command);
	const lines = givingUpLines(text, output);
	if (!run || !lines.length) return undefined;
	const dir = await classes();
	if (!dir) return undefined;
	return { command: `java -cp "${dir}" KronyxStop ${run[1]} ${run[2]} "${run[3]!.trim()}" ${lines.join(",")}` };
}

/** What the stopped run said: the line, the method and the variables, the ones declared last first. */
export function readStop(output: string): StopValues | undefined {
	const at = /^KRONYX_STOP\t(\d+)\t(\S+)/m.exec(output);
	if (!at) return undefined;
	const values = [...output.matchAll(/^KRONYX_VAR\t(\w+)\t(.*)$/gm)].map((m) => ({ name: m[1]!, value: m[2]! })).reverse();
	return values.length ? { line: Number(at[1]), method: at[2]!, values: values.slice(0, 8) } : undefined;
}
