/**
 * What a run did, line by line (vscode-free). The program runs once under the JDK's debugger interface; every line of the
 * project's own code that runs is noted with the variables it changed and what it printed. `whyLine.ts` reads the record
 * back from a wrong or missing line of output to the lines that made it so. One mechanism for every kind of wrong output,
 * in place of a rule for each shape of source code (PLAN-029: the rules named the wrong place in 24 of 43 known faults).
 */
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { helperClasses } from "./helperClasses";

const SOURCE = String.raw`import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;

public class KronyxTrace {
    static final int MAX_STEPS = 20000;
    static String q(String t) {
        StringBuilder b = new StringBuilder("\"");
        for (char c : t.toCharArray()) switch (c) {
            case '"' -> b.append("\\\""); case '\\' -> b.append("\\\\"); case '\n' -> b.append("\\n"); case '\r' -> b.append("\\r"); case '\t' -> b.append("\\t");
            default -> { if (c < 32) b.append(String.format("\\u%04x", (int) c)); else b.append(c); }
        }
        return b.append("\"").toString();
    }
    static Value field(ObjectReference o, String n) { Field f = o.referenceType().fieldByName(n); return f == null ? null : o.getValue(f); }
    static String cut(String t) { return t.length() > 160 ? t.substring(0, 157) + "..." : t; }

    /** Text of a value; "#id" marks an object, so the same one is known again under another name. */
    static String show(Value v, int depth) {
        if (v == null) return "null";
        if (v instanceof StringReference s) return "\"" + cut(s.value()) + "\"";
        if (v instanceof CharValue c) return "'" + c.value() + "'";
        if (v instanceof PrimitiveValue) return v.toString();
        if (v instanceof ArrayReference a) {
            List<String> out = new ArrayList<>();
            int n = Math.min(a.length(), 40);
            boolean flat = a.type() instanceof ArrayType at && !at.componentTypeName().endsWith("[]");
            if (depth > 2 || (depth > 1 && !flat)) return "[...]#" + a.uniqueID();
            if (n > 0) for (Value x : a.getValues(0, n)) out.add(show(x, depth + 1));
            return "[" + String.join(", ", out) + (a.length() > n ? ", ..." : "") + "]#" + a.uniqueID();
        }
        if (v instanceof ObjectReference o) {
            String type = o.referenceType().name();
            if (type.matches("java\\.lang\\.(Integer|Long|Double|Float|Short|Byte|Boolean|Character)")) return show(field(o, "value"), depth);
            if (type.equals("java.lang.StringBuilder") || type.equals("java.lang.StringBuffer")) return text(o) + "#" + o.uniqueID();
            if (type.matches("java\\.util\\..*(Entry|Node)") && field(o, "key") != null) return show(field(o, "key"), depth + 1) + "=" + show(field(o, field(o, "value") != null ? "value" : "val"), depth + 1);
            if (o.referenceType() instanceof ClassType ct) for (ClassType k = ct; k != null; k = k.superclass()) if (k.name().equals("java.lang.Throwable"))
                return type.substring(type.lastIndexOf('.') + 1) + "(" + (field(o, "detailMessage") instanceof StringReference m ? q(cut(m.value())) : "") + ")";
            String plain = library(o, type, depth);
            if (plain != null) return plain;
            if (type.startsWith("java.util.") && !type.startsWith("java.util.regex.") && depth < 2) { String s = collection(o, type, depth); if (s != null) return s + "#" + o.uniqueID(); }
            if (type.startsWith("java.") || type.startsWith("jdk.") || type.startsWith("sun.") || type.startsWith("javax.")) return "#" + o.uniqueID();
            if (o.referenceType() instanceof ClassType ct && ct.isEnum() && field(o, "name") instanceof StringReference en) return en.value();
            String name = type.substring(Math.max(type.lastIndexOf('.'), type.lastIndexOf('$')) + 1);
            // The insides of a library's object say nothing about the program.
            for (String k : LIBRARIES) if (type.startsWith(k.substring(0, k.length() - 1))) return name + "#" + o.uniqueID();
            if (depth > 1) return name + "#" + o.uniqueID();
            List<String> out = new ArrayList<>();
            for (Field f : o.referenceType().visibleFields()) if (!f.isStatic() && !f.isSynthetic() && out.size() < 8) out.add(f.name() + "=" + show(o.getValue(f), depth + 1));
            return name + "{" + String.join(", ", out) + "}#" + o.uniqueID();
        }
        return "?";
    }
    /** The JDK's values that never change, as they print. */
    static String library(ObjectReference o, String type, int depth) {
        switch (type) {
            case "java.math.BigDecimal": {
                long small = ((LongValue) field(o, "intCompact")).value();
                java.math.BigInteger n = small != Long.MIN_VALUE ? java.math.BigInteger.valueOf(small) : field(o, "intVal") instanceof ObjectReference b ? big(b) : null;
                return n == null ? null : new java.math.BigDecimal(n, ((IntegerValue) field(o, "scale")).value()).toString();
            }
            case "java.math.BigInteger": return big(o).toString();
            case "java.time.LocalDate": return whole(o, "year") + "-" + two(o, "month") + "-" + two(o, "day");
            case "java.time.LocalTime": return two(o, "hour") + ":" + two(o, "minute") + (whole(o, "second") != 0 ? ":" + two(o, "second") : "");
            case "java.time.LocalDateTime": return library((ObjectReference) field(o, "date"), "java.time.LocalDate", depth) + "T" + library((ObjectReference) field(o, "time"), "java.time.LocalTime", depth);
            case "java.time.Duration": return java.time.Duration.ofSeconds(whole(o, "seconds"), whole(o, "nanos")).toString();
            case "java.util.Optional": return field(o, "value") == null ? "Optional.empty" : "Optional[" + show(field(o, "value"), depth) + "]";
            case "java.util.concurrent.atomic.AtomicInteger": case "java.util.concurrent.atomic.AtomicLong": return field(o, "value") + "";
            default: return null;
        }
    }
    static long whole(ObjectReference o, String n) { return ((PrimitiveValue) field(o, n)).longValue(); }
    static String two(ObjectReference o, String n) { return String.format("%02d", whole(o, n)); }
    static java.math.BigInteger big(ObjectReference o) {
        java.math.BigInteger n = java.math.BigInteger.ZERO;
        for (Value v : ((ArrayReference) field(o, "mag")).getValues()) n = n.shiftLeft(32).or(java.math.BigInteger.valueOf(((IntegerValue) v).value() & 0xffffffffL));
        return whole(o, "signum") < 0 ? n.negate() : n;
    }
    /** The end of a text being built: that is where it grows. */
    static String text(ObjectReference o) {
        if (!(field(o, "value") instanceof ArrayReference a) || !(field(o, "count") instanceof IntegerValue n)) return "";
        boolean wide = field(o, "coder") instanceof ByteValue c && c.value() == 1;
        int from = Math.max(0, n.value() - 200);
        StringBuilder b = new StringBuilder();
        if (n.value() == from) return "text \"\"";
        List<Value> all = a.getValues(wide ? from * 2 : from, (n.value() - from) * (wide ? 2 : 1));
        for (int i = 0; i < all.size(); i += wide ? 2 : 1) {
            if (all.get(i) instanceof CharValue ch) b.append(ch.value());
            else { int lo = ((ByteValue) all.get(i)).value() & 255, hi = wide ? ((ByteValue) all.get(i + 1)).value() & 255 : 0; b.append((char) (lo | hi << 8)); }
        }
        return "text \"" + (from > 0 ? "..." : "") + b + "\"";
    }
    static String collection(ObjectReference o, String type, int depth) {
        List<String> out = new ArrayList<>();
        Value size = field(o, "size");
        Value map = field(o, "map") != null ? field(o, "map") : field(o, "m");
        if (map instanceof ObjectReference m && type.contains("Set")) return collection(m, m.referenceType().name() + " Set", depth);
        if (field(o, "elementData") instanceof ArrayReference a && size instanceof IntegerValue n) {
            // The last ones as well: that is where a list grows.
            int k = n.value();
            for (int i = 0; i < k; i++) if (i < 8 || i >= k - 4) out.add(show(a.getValue(i), depth + 1)); else if (i == 8) out.add("...");
            return k + " element(s) [" + String.join(", ", out) + "]";
        }
        if (field(o, "elements") instanceof ArrayReference a && field(o, "head") instanceof IntegerValue h && field(o, "tail") instanceof IntegerValue t) {
            for (int i = h.value(); i != t.value() && out.size() < 12; i = (i + 1) % a.length()) out.add(show(a.getValue(i), depth + 1));
            return out.size() + " element(s) [" + String.join(", ", out) + "]";
        }
        boolean set = type.endsWith(" Set");
        if (field(o, "head") instanceof ObjectReference e && size instanceof IntegerValue) {
            for (Value at = e; at instanceof ObjectReference x && out.size() < 16; at = field(x, "after")) out.add(show(field(x, "key"), depth + 1) + (set ? "" : "=" + show(field(x, "value"), depth + 1)));
            return ((IntegerValue) size).value() + " element(s) [" + String.join(", ", out) + "]";
        }
        if (field(o, "root") instanceof ObjectReference e) { tree(e, out, set, depth); return out.size() + " element(s) [" + String.join(", ", out) + "]"; }
        if (field(o, "table") instanceof ArrayReference a) {
            for (Value b : a.getValues()) for (Value at = b; at instanceof ObjectReference x && out.size() < 16; at = field(x, "next")) out.add(show(field(x, "key"), depth + 1) + (set ? "" : "=" + show(field(x, "value"), depth + 1)));
            return out.size() + " element(s) [" + String.join(", ", out) + "]";
        }
        if (size instanceof IntegerValue n) return n.value() + " element(s)";
        return type.contains("Map") || type.contains("Set") || type.contains("List") ? "0 element(s) []" : null;
    }
    static void tree(ObjectReference e, List<String> out, boolean set, int depth) {
        if (field(e, "left") instanceof ObjectReference l) tree(l, out, set, depth);
        if (out.size() < 16) out.add(show(field(e, "key"), depth + 1) + (set ? "" : "=" + show(field(e, "value"), depth + 1)));
        if (field(e, "right") instanceof ObjectReference r) tree(r, out, set, depth);
    }
    static String take(InputStream in) throws IOException { int n = in.available(); return n > 0 ? new String(in.readNBytes(n), StandardCharsets.UTF_8) : ""; }

    static final List<String> LIBRARIES = List.of("java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*", "org.apache.*", "org.junit.*", "org.xml.*", "org.w3c.*", "org.slf4j.*", "com.fasterxml.*", "com.google.*");

    static boolean foreign(String type) {
        if (type.startsWith("Kronyx")) return true;
        for (String k : LIBRARIES) if (type.startsWith(k.substring(0, k.length() - 1))) return true;
        return false;
    }

    /** cp, main class, file to write, then the program's own arguments, each in base64. Stepping goes through every
     *  library the program calls, which a large one makes too slow (POI: over 10 s for one small workbook, nemotron
     *  adv-focus-r42). The second way stops at the project's own lines and nowhere else. */
    public static void main(String[] a) throws Exception {
        if (Boolean.getBoolean("kronyx.lines") || !trace(a, true)) trace(a, false);
        System.exit(0);
    }

    /** False when it ran out of time. */
    static boolean trace(String[] a, boolean stepping) throws Exception {
        StringBuilder rest = new StringBuilder();
        for (int i = 3; i < a.length; i++) rest.append(" \"").append(new String(Base64.getDecoder().decode(a[i]), StandardCharsets.UTF_8).replace("\"", "\\\"")).append("\"");
        LaunchingConnector c = Bootstrap.virtualMachineManager().defaultConnector();
        Map<String, Connector.Argument> env = c.defaultArguments();
        env.get("main").setValue(a[1] + rest);
        env.get("options").setValue("-cp \"" + a[0] + "\"");
        VirtualMachine vm = c.launch(env);
        Process p = vm.process();
        // Stepping that shows nothing of the project for three seconds is inside a library.
        // A busy machine needs longer: the second try has more of both limits.
        final long room = Integer.getInteger("kronyx.room", 1);
        final long begun = System.nanoTime();
        final long[] last = { begun };
        final boolean[] late = { false };
        Thread stop = new Thread(() -> { try {
            while (p.isAlive() && (System.nanoTime() - begun) / 1000000 < 10000 * room && (!stepping || (System.nanoTime() - last[0]) / 1000000 < 3000 * room)) Thread.sleep(50);
            if (p.isAlive()) { late[0] = true; p.destroyForcibly(); }
        } catch (Exception e) { } });
        stop.setDaemon(true); stop.start();
        EventRequestManager m = vm.eventRequestManager();
        ClassPrepareRequest r = m.createClassPrepareRequest();
        if (stepping) r.addClassFilter(a[1]); else for (String f : LIBRARIES) r.addClassExclusionFilter(f);
        r.enable();
        // What the project's code catches: a handler that says nothing leaves no other sign of the error.
        ExceptionRequest thrown = m.createExceptionRequest(null, true, false);
        thrown.enable();
        // A line inside a long loop says no more the thousandth time.
        final int few = Integer.getInteger("kronyx.few", 0);
        Map<Location, Integer> hits = new HashMap<>();
        Location before = null;
        int beforeDepth = 0;
        InputStream so = p.getInputStream(), se = p.getErrorStream();
        int steps = 0;
        // What each frame's variables read at its last stop, by depth.
        List<Map<String, String>> seen = new ArrayList<>();
        List<Method> methods = new ArrayList<>();
        boolean whole = true;
        try (PrintWriter w = new PrintWriter(new BufferedWriter(new FileWriter(a[2], StandardCharsets.UTF_8)))) {
            try {
                for (boolean on = true; on; ) {
                    EventSet set = vm.eventQueue().remove();
                    boolean only = true;
                    for (Event e : set) if (!(e instanceof ExceptionEvent)) only = false;
                    if (!only) last[0] = System.nanoTime();
                    for (Event e : set) {
                        ThreadReference t = null;
                        if (e instanceof ExceptionEvent x) {
                            Location by = x.catchLocation();
                            if (by == null || !x.thread().name().equals("main") || foreign(by.declaringType().name())) continue;
                            try { w.println("{\"d\":0,\"l\":" + by.lineNumber() + ",\"f\":" + q(by.sourcePath()) + ",\"m\":" + q(by.method().name()) + ",\"x\":" + q(show(x.exception(), 0)) + ",\"v\":{}}"); } catch (AbsentInformationException ex) { }
                            continue;
                        }
                        if (!stepping && e instanceof ClassPrepareEvent x) {
                            for (Method k : x.referenceType().methods()) if (!k.isAbstract() && !k.isNative() && (!k.isSynthetic() || k.name().startsWith("lambda$"))) {
                                try { for (Location l : k.allLineLocations()) m.createBreakpointRequest(l).enable(); } catch (AbsentInformationException ex) { }
                            }
                        } else if (!stepping && e instanceof BreakpointEvent b) {
                            if (!b.thread().name().equals("main")) continue;
                            if (few > 0 && hits.merge(b.location(), 1, Integer::sum) >= few) b.request().disable();
                            // One line can have several places to stop: the first says it.
                            int d = b.thread().frameCount();
                            Location at = b.location();
                            boolean same = before != null && d == beforeDepth && at.method().equals(before.method()) && at.lineNumber() == before.lineNumber() && at.codeIndex() > before.codeIndex();
                            before = at; beforeDepth = d;
                            if (!same) t = b.thread();
                        } else if (e instanceof ClassPrepareEvent x) {
                            Method main = x.referenceType().methodsByName("main").stream().filter(k -> k.isStatic() && !k.isAbstract()).findFirst().orElse(null);
                            if (main != null) m.createBreakpointRequest(main.location()).enable();
                            r.disable();
                        } else if (e instanceof BreakpointEvent b) {
                            t = b.thread();
                            StepRequest s = m.createStepRequest(t, StepRequest.STEP_LINE, StepRequest.STEP_INTO);
                            for (String f : LIBRARIES) s.addClassExclusionFilter(f);
                            s.setSuspendPolicy(EventRequest.SUSPEND_ALL);
                            s.enable();
                            b.request().disable();
                        } else if (e instanceof StepEvent x) t = x.thread();
                        else if (e instanceof VMDeathEvent || e instanceof VMDisconnectEvent) on = false;
                        if (t == null) continue;
                        if (++steps > MAX_STEPS) { whole = false; p.destroyForcibly(); break; }
                        int depth = t.frameCount();
                        StackFrame f = t.frame(0);
                        Location l = f.location();
                        // A class the JDK made for a lambda has no source; its output is kept for the next line.
                        String file;
                        try { file = l.sourcePath(); } catch (AbsentInformationException ex) { continue; }
                        String out = take(so), err = take(se);
                        while (seen.size() > depth) { seen.remove(seen.size() - 1); methods.remove(methods.size() - 1); }
                        while (seen.size() < depth) { seen.add(new HashMap<>()); methods.add(null); }
                        boolean fresh = !l.method().equals(methods.get(depth - 1)) || (l.codeIndex() == 0 && l.method().name().equals("main") == false);
                        if (fresh) { seen.set(depth - 1, new HashMap<>()); methods.set(depth - 1, l.method()); }
                        Map<String, String> now = new LinkedHashMap<>();
                        try { for (LocalVariable v : f.visibleVariables()) now.put(v.name(), show(f.getValue(v), 0)); } catch (AbsentInformationException ex) { }
                        for (Field g : l.declaringType().fields()) if (!g.isSynthetic() && now.size() < 40) {
                            if (g.isStatic()) { if (!g.isFinal()) now.put("." + g.name(), show(l.declaringType().getValue(g), 0)); }
                            else if (f.thisObject() != null) now.put("." + g.name(), show(f.thisObject().getValue(g), 0));
                        }
                        Map<String, String> was = seen.get(depth - 1);
                        StringBuilder s = new StringBuilder("{\"d\":" + depth + ",\"l\":" + l.lineNumber() + ",\"f\":" + q(file) + ",\"m\":" + q(l.method().name()) + (fresh ? ",\"n\":1" : "") + (l.method().isConstructor() && l.declaringType().name().indexOf('$') > 0 ? ",\"c\":" + q(l.declaringType().name().replaceAll(".*[$]", "")) : ""));
                        if (!out.isEmpty()) s.append(",\"o\":").append(q(out));
                        if (!err.isEmpty()) s.append(",\"e\":").append(q(err));
                        s.append(",\"v\":{");
                        boolean first = true;
                        for (var k : now.entrySet()) if (!k.getValue().equals(was.get(k.getKey()))) { if (!first) s.append(","); first = false; s.append(q(k.getKey())).append(":").append(q(k.getValue())); }
                        was.clear(); was.putAll(now);
                        w.println(s.append("}}"));
                    }
                    set.resume();
                }
            } catch (VMDisconnectedException e) { }
            if (late[0]) { w.println("{\"end\":false}"); return false; }
            String out = new String(so.readAllBytes(), StandardCharsets.UTF_8), err = new String(se.readAllBytes(), StandardCharsets.UTF_8);
            w.println("{\"end\":" + (whole && p.waitFor() != 137) + ",\"exit\":" + p.exitValue() + ",\"o\":" + q(out) + ",\"e\":" + q(err) + "}");
        }
        return true;
    }
}
`;

/** Runs one test method the way JUnit does, and nothing else of its class: set-up, the test, clean-up. It gives up on what
 *  needs JUnit itself (extensions, parameters other than a temporary folder). */
const RUNNER = String.raw`import java.lang.annotation.Annotation;
import java.lang.reflect.*;
import java.nio.file.*;
import java.util.*;

public class KronyxTest {
    static boolean has(AnnotatedElement e, String... names) {
        for (Annotation a : e.getAnnotations()) for (String n : names) if (a.annotationType().getSimpleName().equals(n)) return true;
        return false;
    }
    static Object folder(Class<?> type) throws Exception {
        Path p = Files.createTempDirectory("kronyx-test-");
        Runtime.getRuntime().addShutdownHook(new Thread(() -> { try (var all = Files.walk(p)) { all.sorted(Comparator.reverseOrder()).forEach(f -> f.toFile().delete()); } catch (Exception e) { } }));
        return type == java.io.File.class ? p.toFile() : p;
    }
    static Object[] given(Executable m) throws Exception {
        Object[] out = new Object[m.getParameterCount()];
        for (int i = 0; i < out.length; i++) {
            Parameter p = m.getParameters()[i];
            if (!has(p, "TempDir")) throw new UnsupportedOperationException("parameter " + p);
            out[i] = folder(p.getType());
        }
        return out;
    }
    static void call(List<Class<?>> all, Object on, String... names) throws Exception {
        for (Class<?> c : all) for (Method m : c.getDeclaredMethods()) if (has(m, names)) { m.setAccessible(true); m.invoke(Modifier.isStatic(m.getModifiers()) ? null : on, given(m)); }
    }
    public static void main(String[] a) throws Exception {
        java.io.PrintStream err = System.err;
        try {
            Class<?> k = Class.forName(a[0]);
            List<Class<?>> up = new ArrayList<>();
            for (Class<?> c = k; c != null && c != Object.class; c = c.getSuperclass()) up.add(0, c);
            for (Class<?> c : up) for (Annotation n : c.getAnnotations()) if (!n.annotationType().getSimpleName().matches("DisplayName[A-Za-z]*|Tags?|Timeout|TestMethodOrder|TestInstance|Execution|Suppress[A-Za-z]*")) throw new UnsupportedOperationException(n.toString());
            Method test = null;
            for (Class<?> c : up) for (Method m : c.getDeclaredMethods()) if (m.getName().equals(a[1]) && has(m, "Test")) test = m;
            if (test == null) throw new UnsupportedOperationException(a[1]);
            Constructor<?> made = k.getDeclaredConstructor();
            made.setAccessible(true);
            test.setAccessible(true);
            Object on = made.newInstance();
            for (Class<?> c : up) for (Field f : c.getDeclaredFields()) if (has(f, "TempDir")) { f.setAccessible(true); f.set(on, folder(f.getType())); }
            call(up, on, "BeforeAll", "BeforeClass");
            call(up, on, "BeforeEach", "Before");
            try { test.invoke(on, given(test)); } finally { call(up, on, "AfterEach", "After"); }
        } catch (InvocationTargetException e) {
            e.getCause().printStackTrace(err);
        }
    }
}
`;

/** One line that ran: its place, how deep, whether the method was just entered, the variables it found changed, and what
 *  had been printed since the line before. */
export interface TraceStep { d: number; l: number; f: string; m: string; n?: 1; /** The nested class, in its constructor. */ c?: string; o?: string; e?: string; v: Record<string, string> }
/** An error the project's code caught; `at` is the step that ran next. */
export interface CaughtError { f: string; l: number; m: string; error: string; at: number }
/** How often a line of a followed test is recorded. */
export const LINE_HITS = 60;
export interface RunTrace { steps: TraceStep[]; exit: number; out: string; err: string; caught?: CaughtError[] }

const classes = helperClasses("trace", { "KronyxTest.java": RUNNER, "KronyxTrace.java": SOURCE }, ["KronyxTrace.class", "KronyxTest.class"]);

/** The tracer's limits on the second try: a minute instead of ten seconds. */
const roomFor = (patient: boolean) => (patient ? "-Dkronyx.room=6 " : "");

/** The words of a shell command, or undefined when it does more than start one program with written-out arguments. */
export function shellWords(command: string): string[] | undefined {
	const out: string[] = [];
	let cur: string | undefined;
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		if (c === "'" || c === '"') {
			const end = command.indexOf(c, i + 1);
			if (end < 0 || (c === '"' && /[$`\\]/.test(command.slice(i, end)))) return undefined;
			cur = (cur ?? "") + command.slice(i + 1, end);
			i = end;
		} else if (/\s/.test(c)) {
			if (cur !== undefined) out.push(cur);
			cur = undefined;
		} else if (/[|;&<>`*?$\\]/.test(c)) return undefined;
		else cur = (cur ?? "") + c;
	}
	if (cur !== undefined) out.push(cur);
	return out;
}

/** The command that runs `java -cp … Main args` under the tracer, and the file its record goes to. */
export async function tracePlan(command: string, patient = false): Promise<{ command: string; file: string } | undefined> {
	const last = command.split(/\s+&&\s+/).at(-1)!.replace(/\s+2>&1\s*$/, "").trim();
	const run = /^java\s+-(?:cp|classpath)\s+("[^"]+"|\S+)\s+([A-Za-z_][\w.]*)(.*)$/.exec(last);
	const args = run && shellWords(run[3]!);
	if (!run || !args) return undefined;
	const dir = await classes();
	if (!dir) return undefined;
	const file = path.join(tmpdir(), `kronyx-trace-${randomUUID()}.jsonl`);
	return { file, command: `java ${roomFor(patient)}-cp "${dir}" KronyxTrace ${run[1]} ${run[2]} "${file}" ${args.map((a) => `'${Buffer.from(a).toString("base64")}'`).join(" ")}`.trim() };
}

/** The command that runs one test method under the tracer. It ends as failed whatever the test does: `readTrace` says. */
export async function testTracePlan(classpath: string, cls: string, test: string, patient = false): Promise<{ command: string; file: string } | undefined> {
	const dir = await classes();
	if (!dir) return undefined;
	const file = path.join(tmpdir(), `kronyx-trace-${randomUUID()}.jsonl`);
	return { file, command: `java ${roomFor(patient)}-Dkronyx.lines=true -Dkronyx.few=${LINE_HITS} -cp "${dir}" KronyxTrace "${dir}${path.delimiter}${classpath}" KronyxTest "${file}" ${[cls, test].map((a) => `'${Buffer.from(a).toString("base64")}'`).join(" ")}; false` };
}

export function readTrace(file: string): RunTrace | undefined {
	try {
		const caught: CaughtError[] = [];
		const rows: Array<TraceStep & { end?: boolean; exit?: number }> = [];
		for (const l of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
			const r = JSON.parse(l) as TraceStep & { end?: boolean; exit?: number; x?: string };
			if (r.x === undefined) rows.push(r); else caught.push({ f: r.f, l: r.l, m: r.m, error: r.x, at: rows.length });
		}
		const end = rows.pop();
		if (!end || end.end !== true || !rows.length) return undefined;
		// What was printed belongs to the line before the stop that saw it.
		const steps = rows.map((r, i) => { const { o: _o, e: _e, ...s } = r; const next = rows[i + 1] ?? end; return { ...s, ...(next.o ? { o: next.o } : {}), ...(next.e ? { e: next.e } : {}) }; });
		// A lambda called again straight away looks like one long call: a parameter that changes is the next call.
		let first: TraceStep | undefined;
		steps.forEach((x) => {
			if (!x.m.startsWith("lambda$")) { if (first && x.d <= first.d) first = undefined; return; }
			if (x.n || !first || first.m !== x.m || first.d !== x.d) { first = x; return; }
			if (!Object.keys(x.v).some((n) => first!.v[n] !== undefined)) return;
			x.v = { ...first.v, ...x.v };
			x.n = 1;
			first = x;
		});
		return { steps, exit: end.exit ?? 0, out: steps.map((s) => s.o ?? "").join(""), err: steps.map((s) => s.e ?? "").join(""), ...(caught.length ? { caught } : {}) };
	} catch {
		return undefined;
	} finally {
		rmSync(file, { force: true });
	}
}
