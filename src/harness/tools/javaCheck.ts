/**
 * Facts about the run's Java files read with the JDK's own compiler API (vscode-free). javac says a name does not
 * resolve; it never says which methods the receiver does have, or that a list is filled and never used. The checker
 * below resolves both from the compiler's symbols, so it names variables and types and never guesses from text.
 *
 * It only reads: annotation processing is off, nothing is generated, and no project code runs. It needs the JDK's
 * `java` on the PATH (11+), no dependency. Any failure resolves to undefined ("no facts"), never an error.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

export type JavaFindingKind = "filled-unread" | "updated-unread" | "no-method";

export interface JavaFinding {
	/** Workspace-relative path. */
	path: string;
	/** 1-based: the variable's declaration, or the call that does not resolve. */
	line: number;
	kind: JavaFindingKind;
	/** The variable, or the method the type does not have. */
	name: string;
	/** no-method: the receiver's type and the methods it has, closest name first. */
	type?: string;
	members?: string[];
	/** filled/updated-unread: the lines that change it. */
	lines?: number[];
}

const MARK = "KRONYX_JAVA";
const TIMEOUT_MS = 20_000;
const MAX_FILES = 30;

/** Java 11 source, run with `java KronyxJavaCheck.java <classpath> <sourcepath> <file>…`. */
export const JAVA_CHECK_SOURCE = String.raw`import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.util.*;
import java.util.stream.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.lang.model.util.ElementFilter;
import javax.tools.*;

public class KronyxJavaCheck {
  static final Set<String> FILLS = new HashSet<>(Arrays.asList("add", "addAll", "addFirst", "addLast", "put", "putAll", "putIfAbsent", "offer", "push", "clear"));

  public static void main(String[] a) throws Exception {
    JavaCompiler c = ToolProvider.getSystemJavaCompiler();
    StandardJavaFileManager fm = c.getStandardFileManager(d -> {}, null, null);
    List<String> opts = Arrays.asList("-proc:none", "-implicit:none", "-cp", a[0], "-sourcepath", a[1]);
    JavacTask task = (JavacTask) c.getTask(null, fm, d -> {}, opts, null, fm.getJavaFileObjects(Arrays.copyOfRange(a, 2, a.length)));
    List<CompilationUnitTree> units = new ArrayList<>();
    for (CompilationUnitTree u : task.parse()) units.add(u);
    task.analyze();
    for (CompilationUnitTree u : units) new Scan(task, u).run();
    System.out.println("${MARK}\tdone");
  }

  static class Scan extends TreePathScanner<Void, Void> {
    final Trees trees; final JavacTask task; final CompilationUnitTree unit; final TypeElement collection, map;
    final Map<Element, Long> declared = new LinkedHashMap<>();
    final Set<Element> containers = new HashSet<>(), read = new HashSet<>();
    final Map<Element, TreeSet<Long>> changed = new HashMap<>();

    Scan(JavacTask t, CompilationUnitTree u) {
      task = t; unit = u; trees = Trees.instance(t);
      collection = t.getElements().getTypeElement("java.util.Collection");
      map = t.getElements().getTypeElement("java.util.Map");
    }

    void run() {
      scan(unit, null);
      for (Map.Entry<Element, Long> e : declared.entrySet()) {
        TreeSet<Long> at = changed.get(e.getKey());
        if (at == null || read.contains(e.getKey())) continue;
        out(containers.contains(e.getKey()) ? "filled-unread" : "updated-unread", e.getValue(), e.getKey().getSimpleName().toString(), "", at.stream().map(String::valueOf).collect(Collectors.joining(",")));
      }
    }

    long line(Tree t) { return unit.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(unit, t)); }

    void out(String kind, long line, String name, String type, String detail) {
      System.out.println(String.join("\t", "${MARK}", kind, unit.getSourceFile().getName(), String.valueOf(line), name, type, detail));
    }

    boolean isA(TypeMirror t, TypeElement of) {
      return of != null && t.getKind() == TypeKind.DECLARED && task.getTypes().isAssignable(task.getTypes().erasure(t), task.getTypes().erasure(of.asType()));
    }

    @Override public Void visitVariable(VariableTree v, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e != null && e.getKind() == ElementKind.LOCAL_VARIABLE) {
        if (isA(e.asType(), collection) || isA(e.asType(), map)) {
          // Only a container this method made: one it was handed may be read by whoever owns it.
          if (v.getInitializer() instanceof NewClassTree) { containers.add(e); declared.put(e, line(v)); }
        } else declared.put(e, line(v));
      }
      return super.visitVariable(v, p);
    }

    @Override public Void visitIdentifier(IdentifierTree id, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e == null) return null;
      TreePath up = getCurrentPath().getParentPath();
      Tree parent = up.getLeaf();
      Tree statement = up.getParentPath() == null ? null : up.getParentPath().getLeaf();
      if (containers.contains(e)) {
        boolean fill = parent instanceof MemberSelectTree && FILLS.contains(((MemberSelectTree) parent).getIdentifier().toString())
          && statement instanceof MethodInvocationTree && up.getParentPath().getParentPath().getLeaf() instanceof ExpressionStatementTree;
        if (fill) changed.computeIfAbsent(e, k -> new TreeSet<>()).add(line(id)); else read.add(e);
        return null;
      }
      Tree.Kind k = parent.getKind();
      boolean step = k == Tree.Kind.POSTFIX_INCREMENT || k == Tree.Kind.PREFIX_INCREMENT || k == Tree.Kind.POSTFIX_DECREMENT || k == Tree.Kind.PREFIX_DECREMENT;
      boolean compound = parent instanceof CompoundAssignmentTree && ((CompoundAssignmentTree) parent).getVariable() == id;
      if ((step || compound) && statement instanceof ExpressionStatementTree) changed.computeIfAbsent(e, x -> new TreeSet<>()).add(line(id));
      else if (!(parent instanceof AssignmentTree && ((AssignmentTree) parent).getVariable() == id && statement instanceof ExpressionStatementTree)) read.add(e);
      return null;
    }

    @Override public Void visitMemberSelect(MemberSelectTree m, Void p) {
      if (getCurrentPath().getParentPath().getLeaf() instanceof MethodInvocationTree && ((MethodInvocationTree) getCurrentPath().getParentPath().getLeaf()).getMethodSelect() == m) {
        TypeMirror t = trees.getTypeMirror(new TreePath(getCurrentPath(), m.getExpression()));
        if (t != null && t.getKind() == TypeKind.DECLARED) {
          String want = m.getIdentifier().toString();
          TypeElement type = (TypeElement) ((DeclaredType) t).asElement();
          List<ExecutableElement> all = ElementFilter.methodsIn(task.getElements().getAllMembers(type));
          if (all.stream().noneMatch(x -> x.getSimpleName().contentEquals(want))) {
            String members = all.stream()
              .filter(x -> x.getModifiers().contains(Modifier.PUBLIC) && !((TypeElement) x.getEnclosingElement()).getQualifiedName().contentEquals("java.lang.Object"))
              .sorted(Comparator.comparingInt((ExecutableElement x) -> distance(want.toLowerCase(), x.getSimpleName().toString().toLowerCase())).thenComparing(x -> x.getSimpleName().toString()).thenComparingInt(x -> x.getParameters().size()))
              .map(x -> x.getSimpleName() + "(" + x.getParameters().stream().map(q -> simple(q.asType())).collect(Collectors.joining(", ")) + ")")
              .distinct().limit(8).collect(Collectors.joining("|"));
            // The method's own name on its own line: a chained call starts lines above it.
            long at = unit.getLineMap().getLineNumber(trees.getSourcePositions().getEndPosition(unit, m));
            out("no-method", at, want, type.getSimpleName().toString(), members);
          }
        }
      }
      return super.visitMemberSelect(m, p);
    }

    static String simple(TypeMirror t) { return t.toString().replaceAll("@[\\w.]+\\s*", "").replaceAll("\\b(?:[a-z_][\\w]*\\.)+(?=[A-Z])", ""); }

    static int distance(String a, String b) {
      if (a.length() > 2 && b.length() > 2 && (a.contains(b) || b.contains(a))) return 0;
      int[] prev = new int[b.length() + 1];
      for (int j = 0; j <= b.length(); j++) prev[j] = j;
      for (int i = 1; i <= a.length(); i++) {
        int[] cur = new int[b.length() + 1];
        cur[0] = i;
        for (int j = 1; j <= b.length(); j++) cur[j] = Math.min(Math.min(cur[j - 1], prev[j]) + 1, prev[j - 1] + (a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1));
        prev = cur;
      }
      return prev[b.length()];
    }
  }
}
`;

/** The checker's marked lines as findings; undefined when it did not finish (its silence would read as "all clear"). */
export function parseJavaCheck(output: string, root: string): JavaFinding[] | undefined {
	const rows = output.split(/\r?\n/).filter((l) => l.startsWith(`${MARK}\t`)).map((l) => l.split("\t"));
	if (!rows.some((r) => r[1] === "done")) return undefined;
	return rows.flatMap((r): JavaFinding[] => {
		const [, kind, file, line, name, type, detail] = r;
		if (kind !== "filled-unread" && kind !== "updated-unread" && kind !== "no-method") return [];
		const at = Number(line);
		if (!file || !name || !Number.isInteger(at) || at < 1) return [];
		const rel = (path.isAbsolute(file) ? path.relative(root, file) : file).replace(/\\/g, "/");
		return [{
			path: rel,
			line: at,
			kind,
			name,
			...(kind === "no-method" ? { type: type ?? "", members: (detail ?? "").split("|").filter(Boolean) } : { lines: (detail ?? "").split(",").map(Number).filter((n) => n > 0) }),
		}];
	});
}

/** Runs the checker over workspace-relative Java files. `classpath` is the project's dependencies (its own classes are
 *  read from source, so this works on a build that failed). */
export async function runJavaCheck(root: string, files: readonly string[], classpath = ""): Promise<JavaFinding[] | undefined> {
	const existing = [...new Set(files)].filter((f) => f.endsWith(".java") && existsSync(path.join(root, f))).slice(0, MAX_FILES);
	if (!existing.length) return undefined;
	try {
		const dir = path.join(tmpdir(), `kronyx-java-check-${createHash("sha256").update(JAVA_CHECK_SOURCE).digest("hex").slice(0, 12)}`);
		mkdirSync(dir, { recursive: true });
		const checker = path.join(dir, "KronyxJavaCheck.java");
		writeFileSync(checker, JAVA_CHECK_SOURCE);
		const sources = ["src/main/java", "src/test/java"].map((d) => path.join(root, d)).filter((d) => existsSync(d));
		const { stdout } = await promisify(execFile)("java", [checker, classpath || root, sources.join(path.delimiter) || root, ...existing.map((f) => path.join(root, f))], { cwd: root, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
		return parseJavaCheck(stdout, root);
	} catch {
		return undefined;
	}
}

const lineList = (lines: readonly number[]): string => `line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 5).join(", ")}${lines.length > 5 ? ", …" : ""}`;

/** The finding in plain words, with its lines. */
export function renderJavaFinding(f: JavaFinding): string {
	if (f.kind === "no-method") return `Line ${f.line}: \`${f.type}\` has no method \`${f.name}\`.${f.members?.length ? ` It has: ${f.members.map((m) => `\`${m}\``).join(", ")}.` : ""}`;
	const base = f.path.split("/").pop();
	return f.kind === "filled-unread"
		? `In ${base}, \`${f.name}\` (line ${f.line}) is filled at ${lineList(f.lines ?? [])} and never read: nothing it holds is used.`
		: `In ${base}, \`${f.name}\` (line ${f.line}) is updated at ${lineList(f.lines ?? [])} and never read: its value never reaches the output.`;
}

/** Words in a variable's name that say nothing about which requirement it serves. */
const COMMON = new Set(["count", "counter", "total", "list", "rows", "size", "name", "names", "value", "values", "number", "index", "line", "lines", "file", "files", "text", "result", "results", "path", "paths", "args", "data", "item", "items", "input", "output", "temp", "current"]);

/** The unread-variable findings whose name shares a word with a requirement (`duplicateCount`, "the number of dropped
 *  duplicates is reported"): the likely reason its check fails. */
export function findingsForRequirement(findings: readonly JavaFinding[], requirement: string): JavaFinding[] {
	const text = requirement.toLowerCase();
	return findings.filter((f) => f.kind !== "no-method" && f.name.split(/(?=[A-Z])|_/).map((w) => w.toLowerCase()).some((w) => w.length >= 4 && !COMMON.has(w) && new RegExp(`\\b${w.replace(/(?:es|s|d|ed)$/, "")}`).test(text)));
}
