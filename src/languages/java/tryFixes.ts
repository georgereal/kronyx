/**
 * Fixes for build errors that were compiled before they are suggested (vscode-free). The JDK's compiler reads the project's
 * sources in memory; for each error a small set of edits is made in a copy (an argument taken out, put in or swapped, a
 * declared type, a name that is close, a conversion, a missing bracket) and compiled. Only an edit that removes the error
 * and brings no new one is offered. A rule that reads the message can be wrong; an edit that was compiled can not be wrong
 * about compiling. What it does to the program is the model's to judge, so the harness only makes the ones that leave the
 * meaning alone (PLAN-029 step 3). Nothing on disk is touched.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { helperClasses } from "./helperClasses";
import type { BuildHint, FixPart } from "../types";

const SOURCE = String.raw`import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.tools.*;

public class KronyxFix {
    record Err(String file, String code, String text, long line, int pos, int from, int to) { String key() { return file + "|" + text; } }
    record Edit(String file, int from, int to, String text) { }
    record Way(String kind, int cost, String what, List<Edit> edits) { }

    static final JavaCompiler JAVAC = ToolProvider.getSystemJavaCompiler();
    static StandardJavaFileManager files;
    static List<String> options;
    static final Map<String, String> texts = new LinkedHashMap<>();
    static long deadline;
    static boolean parseOnly;
    /** Files the request keeps as they are: no fix is made in them. */
    static Set<String> keep = Set.of();

    static class Text extends SimpleJavaFileObject {
        final String name, text;
        Text(String name, String text) { super(URI.create("string:///" + name.replace(' ', '_')), Kind.SOURCE); this.name = name; this.text = text; }
        @Override public CharSequence getCharContent(boolean x) { return text; }
        @Override public boolean isNameCompatible(String simple, Kind kind) { return name.endsWith("/" + simple + kind.extension) || name.equals(simple + kind.extension); }
    }
    /** The compiler hands sources back in a wrapper of its own. */
    static String name(FileObject f) { String p = f.toUri().getPath().substring(1); for (String n : texts.keySet()) if (n.replace(' ', '_').equals(p)) return n; return p; }
    static JavacTask task(Map<String, String> of, List<Err> out) {
        List<Text> units = new ArrayList<>();
        of.forEach((n, t) -> units.add(new Text(n, t)));
        return (JavacTask) JAVAC.getTask(null, files, d -> {
            if (d.getKind() != Diagnostic.Kind.ERROR || d.getSource() == null) return;
            out.add(new Err(name(d.getSource()), d.getCode(), d.getMessage(Locale.ENGLISH), d.getLineNumber(), (int) d.getPosition(), (int) d.getStartPosition(), (int) d.getEndPosition()));
        }, options, null, units);
    }
    static List<Err> compile(Map<String, String> of) {
        List<Err> out = new ArrayList<>();
        try { JavacTask t = task(of, out); if (parseOnly) t.parse(); else t.analyze(); } catch (Throwable e) { out.add(new Err("", "crash", String.valueOf(e), 0, 0, 0, 0)); }
        return out;
    }
    static Map<String, String> with(List<Edit> edits) {
        Map<String, String> now = new LinkedHashMap<>(texts);
        List<Edit> order = new ArrayList<>(edits);
        order.sort(Comparator.comparingInt((Edit e) -> e.from).reversed());
        for (Edit e : order) { String t = now.get(e.file); now.put(e.file, t.substring(0, e.from) + e.text + t.substring(e.to)); }
        return now;
    }
    /** Where an error stood before the edits moved it. */
    static int back(Err x, List<Edit> edits) {
        int p = x.pos;
        List<Edit> order = new ArrayList<>(edits);
        order.sort(Comparator.comparingInt((Edit d) -> d.from));
        for (Edit d : order) if (d.file.equals(x.file) && d.from < p) p -= d.text.length() - (d.to - d.from);
        return p;
    }
    /** How many errors an edit takes away, or 0 when this one stays or a new one comes. */
    static int cleared(Err e, List<Err> base, List<Edit> edits) {
        List<Err> after = compile(with(edits));
        List<Err> left = new ArrayList<>(base);
        int shown = 0;
        for (Err x : after) {
            Err was = null;
            // The same words on another line are another error (nemotron adv-focus-r43 T24: a method was given the type its
            // callers wanted, and its own return statement failed with the very message that was cured).
            int row = lineAt(texts.get(x.file), Math.max(0, Math.min(back(x, edits), texts.get(x.file).length())));
            for (Err b : left) if (b.key().equals(x.key()) && lineAt(texts.get(b.file), Math.min(b.pos, texts.get(b.file).length())) == row && (was == null || Math.abs(b.pos - back(x, edits)) < Math.abs(was.pos - back(x, edits)))) was = b;
            // The same complaint about the same place, worded with the type as it is now.
            if (was == null) for (Err b : left) if (b.file.equals(x.file) && b.code.equals(x.code) && b.pos == back(x, edits)) was = b;
            if (was == null && shown(x, after, base, edits)) { shown++; continue; }
            if (was == null) return 0;
            left.remove(was);
        }
        if (!left.contains(e)) return 0;
        // What parses can still mean nothing: the changed lines have to hold in the type check as well.
        if (parseOnly && after.isEmpty()) {
            Map<String, String> now = with(edits);
            parseOnly = false;
            try { for (Err x : compile(now)) for (Edit d : edits) if (x.file.equals(d.file) && Math.abs(x.line - lineAt(texts.get(d.file), d.from)) < 1) return 0; } finally { parseOnly = true; }
        }
        return base.size() - (after.size() - shown);
    }
    static final Pattern FLOW = Pattern.compile("except\\.never\\.thrown|unreported\\.exception|var\\.might|var\\.not\\.initialized|missing\\.ret\\.stmt|unreachable|initializer\\.must|not\\.exhaustive|effectively\\.final");
    /** An error that was there and could not be seen: javac looks at what a class's code can reach only once its types are
     *  right. It has nothing to do with the edit when it stands on another line and names nothing the edit has. */
    static boolean shown(Err x, List<Err> after, List<Err> base, List<Edit> edits) {
        if (parseOnly || !FLOW.matcher(x.code).find()) return false;
        if (after.stream().anyMatch(k -> k.file.equals(x.file) && !FLOW.matcher(k.code).find()) || base.stream().noneMatch(k -> k.file.equals(x.file) && !FLOW.matcher(k.code).find())) return false;
        for (Edit d : edits) {
            if (!d.file.equals(x.file)) continue;
            if (lineAt(texts.get(d.file), d.from) == lineAt(texts.get(d.file), Math.max(0, back(x, edits)))) return false;
            String gone = texts.get(d.file).substring(d.from, d.to);
            if (Pattern.compile("\\b(?:throws?|try|catch|return|break|continue)\\b").matcher(gone).find()) return false;
            Matcher w = Pattern.compile("[A-Za-z_]\\w+").matcher(d.text + " " + gone);
            while (w.find()) if (!MODS.contains(w.group()) && Pattern.compile("\\b" + w.group() + "\\b").matcher(x.text).find()) return false;
        }
        return true;
    }

    static JavacTask tree;
    static Trees trees;
    static SourcePositions at;
    static final Map<String, CompilationUnitTree> units = new HashMap<>();
    static int start(CompilationUnitTree u, Tree t) { return (int) at.getStartPosition(u, t); }
    static int end(CompilationUnitTree u, Tree t) { return (int) at.getEndPosition(u, t); }
    static String of(String f, CompilationUnitTree u, Tree t) { return texts.get(f).substring(start(u, t), end(u, t)); }
    static TreePath node(CompilationUnitTree u, int pos) {
        TreePath[] best = new TreePath[1];
        new TreePathScanner<Void, Void>() {
            @Override public Void scan(Tree t, Void v) {
                if (t == null) return null;
                int a = start(u, t), b = end(u, t);
                if (a >= 0 && b >= 0 && a <= pos && pos < Math.max(b, a + 1)) best[0] = new TreePath(getCurrentPath(), t);
                return super.scan(t, v);
            }
        }.scan(new TreePath(u), null);
        return best[0];
    }
    static TreePath up(TreePath p, Class<?>... kinds) {
        for (; p != null; p = p.getParentPath()) for (Class<?> k : kinds) if (k.isInstance(p.getLeaf())) return p;
        return null;
    }
    static String simple(TypeMirror t) { return t == null ? "" : simple(t.toString()); }
    static String simple(String t) { return t.replaceAll("\\b(?:[a-z_][\\w]*\\.)+(?=[A-Z])", "").replaceAll("@\\w+ ", ""); }
    static boolean named(String t) { return t.matches("[A-Za-z][\\w.]*(?:<[\\w<>, .?\\[\\]]+>)?(?:\\[\\])*") && !t.matches("null|none|void|Object|.*\\b(?:capture|INT)\\b.*"); }
    static TypeMirror type(TreePath p) { try { return trees.getTypeMirror(p); } catch (RuntimeException e) { return null; } }

    static int far(String a, String b) {
        a = a.toLowerCase(); b = b.toLowerCase();
        int[][] d = new int[a.length() + 1][b.length() + 1];
        for (int i = 0; i <= a.length(); i++) for (int j = 0; j <= b.length(); j++)
        {
            d[i][j] = i == 0 ? j : j == 0 ? i : Math.min(Math.min(d[i - 1][j], d[i][j - 1]) + 1, d[i - 1][j - 1] + (a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1));
            // Two letters the wrong way round are one slip: \`coutn\`.
            if (i > 1 && j > 1 && a.charAt(i - 1) == b.charAt(j - 2) && a.charAt(i - 2) == b.charAt(j - 1)) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
        }
        return d[a.length()][b.length()];
    }
    static final List<String> COMMON = List.of("Override", "Deprecated", "FunctionalInterface", "SuppressWarnings", "SafeVarargs", "String", "StringBuilder", "Integer", "Double", "Boolean", "Character", "Object", "System", "Exception", "RuntimeException", "IllegalArgumentException", "IllegalStateException", "Runnable", "Iterable", "Thread", "Math");
    static boolean near(String a, String b) {
        if (a.isEmpty() || b.isEmpty()) return false;
        String x = a.toLowerCase(), y = b.toLowerCase();
        return far(a, b) <= Math.max(1, Math.min(a.length(), b.length()) / 3) || (Math.min(a.length(), b.length()) > 2 && (x.endsWith(y) || y.endsWith(x) || x.startsWith(y) || y.startsWith(x)));
    }
    /** Variables that can be named at a place, the nearest first. */
    static List<VariableElement> inScope(TreePath p, int pos) {
        List<VariableElement> out = new ArrayList<>();
        try {
            for (Scope s = trees.getScope(p); s != null; s = s.getEnclosingScope()) {
                for (Element e : s.getLocalElements()) if (e instanceof VariableElement v && !out.contains(v) && !v.getSimpleName().contentEquals("this") && !v.getSimpleName().contentEquals("super")) out.add(v);
                if (s.getEnclosingClass() != null) for (Element e : s.getEnclosingClass().getEnclosedElements()) if (e instanceof VariableElement v && !out.contains(v)) out.add(v);
            }
        } catch (RuntimeException e) { }
        return out.size() > 24 ? out.subList(0, 24) : out;
    }
    static String plain(String t) { return t.equals("Integer") ? "int" : t.toLowerCase(); }
    static Edit retype(Element e, String to) {
        TreePath p = trees.getPath(e);
        if (p == null || !named(to)) return null;
        String f = file(p.getCompilationUnit());
        Tree t = p.getLeaf() instanceof VariableTree v ? v.getType() : p.getLeaf() instanceof MethodTree m ? m.getReturnType() : null;
        if (f == null || t == null || start(p.getCompilationUnit(), t) < 0) return null;
        String was = of(f, p.getCompilationUnit(), t);
        // A smaller number type compiles where += hides the loss, and cuts the value.
        List<String> sizes = List.of("byte", "short", "int", "long", "float", "double");
        int now = sizes.indexOf(plain(was)), then = sizes.indexOf(plain(to));
        if (then >= 0 && now > then) return null;
        return was.equals("var") || was.equals(to) ? null : new Edit(f, start(p.getCompilationUnit(), t), end(p.getCompilationUnit(), t), to);
    }
    static String file(CompilationUnitTree u) { for (var e : units.entrySet()) if (e.getValue() == u) return e.getKey(); return null; }
    static void add(List<Way> out, String kind, int cost, String what, Edit... edits) { for (Edit e : edits) if (e == null || keep.contains(e.file)) return; out.add(new Way(kind, cost, what, List.of(edits))); }

    /** An expression of the wrong type: written otherwise, converted, or what holds or takes it declared otherwise. */
    /** The needed type with its package, as javac names it: the parameter has the short name. */
    static String wantFull;
    static void convert(List<Way> out, String f, CompilationUnitTree u, TreePath p, String found, String required) {
        if (p == null || !(p.getLeaf() instanceof ExpressionTree x)) return;
        int a = start(u, x), b = end(u, x);
        if (a < 0 || b < 0) return;
        String t = of(f, u, x);
        if (x instanceof LiteralTree l) {
            if (l.getValue() instanceof String s) {
                // A '2' where a number belongs compiles and is 50.
                if (s.length() == 1 && (required == null || required.matches("char|Character"))) add(out, "literal", 1, t, new Edit(f, a, b, s.equals("'") ? "'\\''" : "'" + s + "'"));
                if (s.matches("-?\\d+(?:\\.\\d+)?")) add(out, "literal", 1, t, new Edit(f, a, b, s));
                // The text of an enum's value where the value belongs.
                for (TypeElement e : enums(required)) for (Element k : e.getEnclosedElements()) if (k.getKind() == ElementKind.ENUM_CONSTANT && k.getSimpleName().toString().equalsIgnoreCase(s.trim().replaceAll("[ -]+", "_"))) { add(out, "literal", 0, t, new Edit(f, a, b, e.getSimpleName() + "." + k.getSimpleName())); add(out, "literal", 2, t, new Edit(f, a, b, simple(e.asType()) + "." + k.getSimpleName())); }
            } else if (l.getValue() instanceof Character c) add(out, "literal", 1, t, new Edit(f, a, b, "\"" + (c == '"' ? "\\\"" : t.substring(1, t.length() - 1)) + "\""));
            else if (l.getValue() instanceof Number) add(out, "literal", 1, t, new Edit(f, a, b, "\"" + t + "\""));
        }
        String mine = simple(type(p));
        if (!named(mine) && found != null) mine = found;
        Tree parent = p.getParentPath().getLeaf();
        if (parent instanceof VariableTree) add(out, "declare", 2, mine, retype(trees.getElement(p.getParentPath()), mine));
        if (parent instanceof AssignmentTree s && s.getExpression() == x) { Element e = trees.getElement(new TreePath(p.getParentPath(), s.getVariable())); if (e != null) add(out, "declare", 2, mine, retype(e, mine)); }
        if (parent instanceof ReturnTree) { TreePath m = up(p, MethodTree.class, LambdaExpressionTree.class); if (m != null && m.getLeaf() instanceof MethodTree) add(out, "returns", 2, mine, retype(trees.getElement(m), mine)); }
        Element self = x instanceof IdentifierTree || x instanceof MemberSelectTree ? trees.getElement(p) : x instanceof MethodInvocationTree c ? trees.getElement(new TreePath(p, c.getMethodSelect())) : null;
        if (self != null && required != null) add(out, self instanceof VariableElement ? "declare" : "returns", 2, required, retype(self, required));
        if (required != null) atHand(out, f, u, p, required);
        // A class with a method that makes one from what is at hand, as OPCPackage.open(stream) does.
        TypeElement made = wantFull == null || wantFull.startsWith("java.lang.") ? null : tree.getElements().getTypeElement(wantFull.replaceAll("<.*", ""));
        TypeMirror given = type(p);
        TypeElement want = wantFull == null ? null : tree.getElements().getTypeElement(wantFull.replaceAll("<.*", ""));
        // javac leaves an expression it rejects without a type: what it names has one.
        TypeMirror gives = given != null && given.getKind() != TypeKind.ERROR ? given : declared(self);
        if (want != null && gives != null && wider(gives, want.asType())) { Element to = into(p); List<Edit> w = to == null ? null : widen(to, gives, want.asType()); if (w != null && !w.isEmpty()) add(out, "wider", 1, simple(gives) + " " + simple(want.asType()), w.toArray(new Edit[0])); }
        if (made != null && given != null && given.getKind() != TypeKind.ERROR) for (Element k : made.getEnclosedElements())
            if (k instanceof ExecutableElement e && e.getKind() == ElementKind.METHOD && e.getModifiers().contains(Modifier.STATIC) && e.getModifiers().contains(Modifier.PUBLIC) && e.getParameters().size() == 1 && tree.getTypes().isSameType(tree.getTypes().erasure(e.getReturnType()), tree.getTypes().erasure(made.asType())) && tree.getTypes().isAssignable(given, e.getParameters().get(0).asType()))
                for (String n : List.of(made.getSimpleName().toString(), made.getQualifiedName().toString())) add(out, "convert", n.contains(".") ? 4 : 3, n, new Edit(f, a, b, n + "." + e.getSimpleName() + "(" + t + ")"));
        // What takes it as an argument.
        List<? extends ExpressionTree> args = parent instanceof MethodInvocationTree c ? c.getArguments() : parent instanceof NewClassTree n ? n.getArguments() : List.of();
        int k = args.indexOf(x);
        if (k >= 0) {
            Element m = trees.getElement(p.getParentPath());
            if (m instanceof ExecutableElement e && k < e.getParameters().size()) add(out, "declare", 3, mine, retype(e.getParameters().get(k), mine));
            if (parent instanceof MethodInvocationTree c && c.getMethodSelect() instanceof MemberSelectTree s) holder(out, new TreePath(new TreePath(p.getParentPath(), s), s.getExpression()), mine);
        }
        boolean simple = x instanceof IdentifierTree || x instanceof MemberSelectTree || x instanceof MethodInvocationTree || x instanceof ArrayAccessTree || x instanceof LiteralTree;
        String in = simple || x instanceof NewClassTree ? t : "(" + t + ")";
        // Reading a text as a number, or a number as text. A cast is left out: it can cut the value.
        // How many there are is seldom what was meant where a sum or an element is needed: only for a receiver called so.
        String around = texts.get(f).substring(Math.max(0, texts.get(f).lastIndexOf('\n', a) + 1), a);
        boolean counted = Pattern.compile("(?i)(?:count|size|length|len|number)\\w*\\W*$|(?i)(?:count|size|length|number)\\w*\\s*=").matcher(around).find();
        for (String w : List.of("Integer.parseInt($)", "Long.parseLong($)", "Double.parseDouble($)", "new java.math.BigDecimal($)", "String.valueOf($)", "@.toString()", "@.length()", "@.size()", "@.length", "@.get()", "@.getMessage()", "java.nio.file.Path.of($)", "java.util.List.of($)", "java.util.Arrays.asList($)", "@.toCharArray()", "@.toList()", "new java.util.ArrayList<>($)", "java.math.BigDecimal.valueOf($)", "java.time.LocalDate.parse($)", "java.util.Optional.of($)", "@.toPath()", "@.toFile()", "@ != null", "!@.isEmpty()", "@ != 0"))
            if (!w.matches("@\\.(?:length|size).*") || counted)
            // These say something about the value and are not the value: offered only when nothing else compiles.
            add(out, "convert", w.matches("@\\.(?:length|size).*") ? 1 : w.matches(".*(?:!=|!@).*") ? 8 : w.matches("(?:Integer|Long|Double)\\.parse.*|String\\.valueOf.*|@\\.get\\(\\)") ? 4 : 6, w, new Edit(f, a, b, w.replace("$", t).replace("@", in)));
    }
    /** What a method does says little about what it is for: \`readCsv\` does not stand in for \`readXlsx\`. */
    static final Set<String> VERBS = Set.of("read", "load", "parse", "print", "write", "make", "create", "build", "format", "find", "compute", "calculate", "convert", "process", "handle", "with", "from", "into", "value", "string", "list");
    static Set<String> parts(String name) { Set<String> all = new HashSet<>(); for (String w : name.split("(?<=[a-z0-9])(?=[A-Z])|\\W+|_")) if (w.length() > 2 && !VERBS.contains(w.toLowerCase())) all.add(w.length() > 3 ? w.toLowerCase().replaceAll("(?<!s)s$", "") : w.toLowerCase()); return all; }
    /** What the program already has of the type that is needed: another of its methods for the same arguments, or a variable
     *  named after the same thing (nemotron adv-focus-r43: \`readXlsx\` returned the rows \`readXlsxOutput\` did not, and
     *  \`filesizeBytes\` stood beside \`filesizeStr\`; neither was named). */
    static void atHand(List<Way> out, String f, CompilationUnitTree u, TreePath p, String need) {
        ExpressionTree x = (ExpressionTree) p.getLeaf();
        int a = start(u, x);
        if (x instanceof MethodInvocationTree c && c.getMethodSelect() instanceof ExpressionTree s) {
            String now = s instanceof MemberSelectTree m ? m.getIdentifier().toString() : s.toString();
            TreePath in = up(p, MethodTree.class), top = up(p, ClassTree.class);
            for (CompilationUnitTree o : units.values()) new TreePathScanner<Void, Void>() {
                @Override public Void visitMethod(MethodTree m, Void v) {
                    TreePath home = up(getCurrentPath(), ClassTree.class);
                    boolean fixed = m.getModifiers().getFlags().contains(Modifier.STATIC), same = top != null && home != null && home.getLeaf() == top.getLeaf();
                    if (m.getReturnType() == null || in != null && in.getLeaf() == m || m.getParameters().size() != c.getArguments().size() || m.getParameters().isEmpty() || !fixed && !same || home == null) return super.visitMethod(m, v);
                    if (trees.getElement(getCurrentPath()) instanceof ExecutableElement e && simple(e.getReturnType()).equals(need) && !(same && m.getName().contentEquals(now))) {
                        Set<String> both = parts(now);
                        both.retainAll(parts(m.getName().toString()));
                        String n = (same ? "" : ((ClassTree) home.getLeaf()).getSimpleName() + ".") + m.getName();
                        if (!both.isEmpty()) add(out, "instead", 1, m.getName().toString(), new Edit(f, start(u, s), end(u, s), n));
                    }
                    return super.visitMethod(m, v);
                }
            }.scan(o, null);
        }
        // The one that is being declared or set does not hold anything yet.
        TreePath up = p.getParentPath();
        while (up != null && up.getLeaf() instanceof ExpressionTree && !(up.getLeaf() instanceof AssignmentTree)) up = up.getParentPath();
        Tree parent = up == null ? null : up.getLeaf();
        String set = parent instanceof VariableTree d ? d.getName().toString() : parent instanceof AssignmentTree d ? d.getVariable().toString() : "";
        Set<String> mine = parts(of(f, u, x));
        // What the expression already reads from holds something else: \`text\` is not \`text.charAt(i)\`.
        Set<String> read = new HashSet<>();
        new TreeScanner<Void, Void>() { @Override public Void visitIdentifier(IdentifierTree i, Void v) { read.add(i.getName().toString()); return null; } }.scan(x, null);
        for (VariableElement v : inScope(p, a)) {
            if (read.contains(v.getSimpleName().toString())) continue;
            Set<String> both = parts(v.getSimpleName().toString());
            both.retainAll(mine);
            if (!both.isEmpty() && !v.getSimpleName().contentEquals(set) && !v.getSimpleName().contentEquals(x.toString()) && simple(v.asType()).equals(need)) add(out, "variable", 1, v.getSimpleName() + " " + need, new Edit(f, a, end(u, x), v.getSimpleName().toString()));
        }
    }
    static final Map<String, String> BOX = Map.of("int", "Integer", "long", "Long", "double", "Double", "boolean", "Boolean", "char", "Character");
    /** An import that hides a class of the project with the same name, which stands beside this file and needs none. */
    static void hidden(List<Way> out, String f, CompilationUnitTree u) {
        String home = u.getPackageName() == null ? "" : u.getPackageName().toString();
        for (ImportTree i : u.getImports()) {
            String q = i.getQualifiedIdentifier().toString(), n = q.substring(q.lastIndexOf('.') + 1);
            if (i.isStatic() || n.equals("*") || q.equals(home + "." + n)) continue;
            for (CompilationUnitTree c : units.values()) if (c != u && home.equals(c.getPackageName() == null ? "" : c.getPackageName().toString()))
                for (Tree t : c.getTypeDecls()) if (t instanceof ClassTree k && k.getSimpleName().contentEquals(n)) add(out, "import", 0, n, new Edit(f, start(u, i), end(u, i), ""));
        }
    }
    /** The project's enums of that name. */
    static List<TypeElement> enums(String name) {
        List<TypeElement> out = new ArrayList<>();
        if (name != null) for (CompilationUnitTree c : units.values()) new TreePathScanner<Void, Void>() {
            @Override public Void visitClass(ClassTree t, Void v) { if (trees.getElement(getCurrentPath()) instanceof TypeElement e && e.getKind() == ElementKind.ENUM && (e.getSimpleName().contentEquals(name) || simple(e.asType()).equals(name) || e.getQualifiedName().contentEquals(name))) out.add(e); return super.visitClass(t, v); }
        }.scan(c, null);
        return out;
    }
    /** The type a value has when nothing says what it should be: what the compiler finds for var. */
    static TypeMirror free(Edit asVar, String file, String name, int near) {
        TypeMirror[] found = { null };
        try {
            JavacTask t = task(with(List.of(asVar)), new ArrayList<>());
            List<CompilationUnitTree> all = new ArrayList<>();
            for (CompilationUnitTree u : t.parse()) all.add(u);
            t.analyze();
            Trees of = Trees.instance(t);
            for (CompilationUnitTree u : all) if (name(u.getSourceFile()).equals(file)) new TreePathScanner<Void, Void>() {
                @Override public Void visitVariable(VariableTree v, Void x) { long at = of.getSourcePositions().getStartPosition(u, v); Element e = of.getElement(getCurrentPath()); if (v.getName().contentEquals(name) && Math.abs(at - near) < 200 && found[0] == null && e != null) found[0] = e.asType(); return super.visitVariable(v, x); }
            }.scan(u, null);
        } catch (Throwable e) { return null; }
        return found[0] == null || found[0].getKind() == TypeKind.ERROR ? null : found[0];
    }
    /** A chain whose declared type does not fit what it makes: the type it makes, in the container that was declared. */
    static void made(List<Way> out, String f, CompilationUnitTree u, TreePath p) {
        TreePath v = up(p, VariableTree.class, ReturnTree.class, LambdaExpressionTree.class);
        Tree was;
        TypeMirror is;
        Element owner;
        if (v != null && v.getLeaf() instanceof VariableTree d && d.getInitializer() != null && d.getType() != null && start(u, d.getType()) >= 0) {
            was = d.getType(); owner = trees.getElement(v);
            is = free(new Edit(f, start(u, was), end(u, was), "var"), f, d.getName().toString(), start(u, d));
        } else if (v != null && v.getLeaf() instanceof ReturnTree r && r.getExpression() != null && up(v, MethodTree.class, LambdaExpressionTree.class) instanceof TreePath m && m.getLeaf() instanceof MethodTree q) {
            was = q.getReturnType(); owner = trees.getElement(m);
            is = free(new Edit(f, start(u, r), end(u, r), "{ var kronyxMade = " + of(f, u, r.getExpression()) + "; if (true) throw new RuntimeException(); }"), f, "kronyxMade", start(u, r));
        } else return;
        if (is == null || owner == null || is.toString().matches(".*(?:\\bcapture\\b|\\?|&|<Object|Object>).*")) return;
        String now = simple(is).replaceAll(",(?=\\S)", ", "), box = of(f, u, was);
        int g = now.indexOf('<');
        if (g > 0 && box.indexOf('<') > 0) add(out, v.getLeaf() instanceof ReturnTree ? "returns" : "declare", 1, now, new Edit(f, start(u, was), end(u, was), box.substring(0, box.indexOf('<')) + now.substring(g)));
        add(out, v.getLeaf() instanceof ReturnTree ? "returns" : "declare", 3, now, new Edit(f, start(u, was), end(u, was), now));
    }
    /** What stands for + - * / < > on objects that are amounts or moments. */
    static void amounts(List<Way> out, String f, CompilationUnitTree u, BinaryTree b, TreePath p) {
        String l = simple(type(new TreePath(p, b.getLeftOperand()))), r = simple(type(new TreePath(p, b.getRightOperand())));
        String x = of(f, u, b.getLeftOperand()), y = of(f, u, b.getRightOperand());
        String k = b.getKind().name(), op = Map.of("LESS_THAN", "<", "GREATER_THAN", ">", "LESS_THAN_EQUAL", "<=", "GREATER_THAN_EQUAL", ">=").get(k);
        if (!x.matches("[\\w.]+(?:\\([^()]*\\))?")) x = "(" + x + ")";
        int a = start(u, b), z = end(u, b);
        boolean number = r.matches("int|long|short|Integer|Long"), big = l.matches("BigDecimal|BigInteger"), time = l.matches("Duration|Period|Local(?:Date|Time|DateTime)|Instant|ZonedDateTime|OffsetDateTime|Year|YearMonth");
        if (op != null && l.equals(r) && (big || time)) add(out, "mend", 1, op, new Edit(f, a, z, x + ".compareTo(" + y + ") " + op + " 0"));
        if (big) {
            String m = Map.of("PLUS", "add", "MINUS", "subtract", "MULTIPLY", "multiply", "DIVIDE", "divide").get(k);
            String v = number ? l + ".valueOf(" + y + ")" : y;
            if (m != null && (number || r.equals(l))) add(out, m.equals("divide") ? "fix" : "mend", 1, m, new Edit(f, a, z, x + "." + m + "(" + v + ")"));
            if (op != null && number) add(out, "mend", 1, op, new Edit(f, a, z, x + ".compareTo(" + l + ".valueOf(" + y + ")) " + op + " 0"));
        }
        String m = Map.of("PLUS", "plus", "MINUS", "minus").get(k);
        if (time && m != null && !number) add(out, "mend", 1, m, new Edit(f, a, z, x + "." + m + "(" + y + ")"));
        if (time && "minus".equals(m) && l.equals(r) && !l.matches("Duration|Period")) add(out, "fix", 1, "between", new Edit(f, a, z, "java.time.Duration.between(" + y + ", " + of(f, u, b.getLeftOperand()) + ")"));
        // A number says no unit: that is for whoever knows what is counted.
        if (time && m != null && number) for (String w : l.matches("LocalDate|Period") ? List.of("Days", "Weeks", "Months") : l.startsWith("Year") ? List.of("Years", "Months") : List.of("Hours", "Minutes", "Days")) add(out, "fix", 1, w, new Edit(f, a, z, x + "." + m + w + "(" + y + ")"));
        if (l.equals("Duration") && number && k.equals("MULTIPLY")) add(out, "mend", 1, "multipliedBy", new Edit(f, a, z, x + ".multipliedBy(" + y + ")"));
        if (l.equals("Duration") && number && k.equals("DIVIDE")) add(out, "mend", 1, "dividedBy", new Edit(f, a, z, x + ".dividedBy(" + y + ")"));
    }
    /** A list or map declared to hold something else than what is put into it. */
    static void holder(List<Way> out, TreePath p, String mine) {
        Element e = trees.getElement(p);
        TreePath d = e == null ? null : trees.getPath(e);
        if (d == null || !(d.getLeaf() instanceof VariableTree v) || !(v.getType() instanceof ParameterizedTypeTree t) || !named(mine)) return;
        String f = file(d.getCompilationUnit());
        String box = BOX.getOrDefault(mine, mine);
        for (Tree a : t.getTypeArguments()) if (f != null) {
            Edit one = new Edit(f, start(d.getCompilationUnit(), a), end(d.getCompilationUnit(), a), box);
            add(out, "declare", 2, box, one);
            // Written out a second time on the right.
            if (v.getInitializer() instanceof NewClassTree n && n.getIdentifier() instanceof ParameterizedTypeTree r && r.getTypeArguments().size() == t.getTypeArguments().size()) {
                Tree b = r.getTypeArguments().get(t.getTypeArguments().indexOf(a));
                add(out, "declare", 2, box, one, new Edit(f, start(d.getCompilationUnit(), b), end(d.getCompilationUnit(), b), box));
            }
        }
    }
    /** The name of a type in a file, and the import it takes there when the file has none; null when another class has it. */
    static String nameIn(String f, TypeMirror t, List<Edit> imports) {
        CompilationUnitTree u = units.get(f);
        String src = texts.get(f), pack = u.getPackageName() == null ? "" : u.getPackageName().toString();
        Matcher m = Pattern.compile("\\b((?:[a-z_]\\w*\\.)+)([A-Z]\\w*)").matcher(t.toString());
        while (m.find()) {
            String in = m.group(1).substring(0, m.group(1).length() - 1), top = in + "." + m.group(2);
            if (in.equals("java.lang") || in.equals(pack)) continue;
            boolean has = false;
            int last = -1;
            for (ImportTree i : u.getImports()) {
                String q = i.getQualifiedIdentifier().toString();
                has |= !i.isStatic() && (q.equals(top) || q.equals(in + ".*"));
                if (!i.isStatic() && !q.equals(top) && q.endsWith("." + m.group(2))) return null;
                last = end(u, i);
            }
            if (has) continue;
            if (last < 0) { last = src.indexOf(";", start(u, u) < 0 ? 0 : start(u, u)) + 1; if (u.getPackageName() == null) return null; }
            int at = src.indexOf("\n", last) + 1;
            Edit add = new Edit(f, at, at, "import " + top + ";\n");
            if (!imports.contains(add)) imports.add(add);
        }
        return simple(t);
    }
    /** What a value goes into: the variable, the parameter or the method's result. */
    static Element into(TreePath p) {
        Tree x = p.getLeaf();
        TreePath q = p.getParentPath();
        while (q != null && q.getLeaf() instanceof ParenthesizedTree) { x = q.getLeaf(); q = q.getParentPath(); }
        if (q == null) return null;
        Tree t = q.getLeaf();
        if (t instanceof VariableTree v && v.getInitializer() == x) return trees.getElement(q);
        if (t instanceof AssignmentTree a && a.getExpression() == x) return trees.getElement(new TreePath(q, a.getVariable()));
        if (t instanceof ReturnTree) { TreePath m = up(q, MethodTree.class, LambdaExpressionTree.class); return m != null && m.getLeaf() instanceof MethodTree ? trees.getElement(m) : null; }
        List<? extends ExpressionTree> args = t instanceof MethodInvocationTree c ? c.getArguments() : t instanceof NewClassTree n ? n.getArguments() : List.of();
        int k = args.indexOf(x);
        if (k < 0) return null;
        if (trees.getElement(q) instanceof ExecutableElement e) return k < e.getParameters().size() ? e.getParameters().get(k) : null;
        return null;
    }
    static TypeMirror declared(Element e) { return e instanceof ExecutableElement m ? m.getReturnType() : e == null ? null : e.asType(); }
    static boolean same(TypeMirror a, TypeMirror b) { try { return a != null && b != null && tree.getTypes().isSameType(tree.getTypes().erasure(a), tree.getTypes().erasure(b)); } catch (RuntimeException x) { return false; } }
    /** Every element is one of wide, and wide is not all of Java's. */
    static boolean wider(TypeMirror wide, TypeMirror narrow) {
        try { return wide instanceof DeclaredType && narrow instanceof DeclaredType && !same(wide, narrow) && !simple(wide).matches("Object|Comparable.*|Serializable|Closeable|AutoCloseable|Cloneable|Iterable.*") && tree.getTypes().isSubtype(tree.getTypes().erasure(narrow), tree.getTypes().erasure(wide)); } catch (RuntimeException x) { return false; }
    }
    /** The project's declarations a value goes through from here on, each with the narrower type, declared with the wider one.
     *  Changing only the first moves the error to the next (nemotron excel-focus-r2: \`SharedStrings\` for a
     *  \`SharedStringsTable\` came back at five builds, once at the method's result and once at its caller). */
    static List<Edit> widen(Element first, TypeMirror wide, TypeMirror narrow) {
        List<Element> all = new ArrayList<>(List.of(first));
        for (int i = 0; i < all.size() && all.size() < 9; i++) {
            Element e = all.get(i);
            for (CompilationUnitTree u : units.values()) new TreePathScanner<Void, Void>() {
                void use(TreePath p) { Element to = into(p); if (to != null && !all.contains(to) && same(declared(to), narrow) && trees.getPath(to) != null) all.add(to); }
                @Override public Void visitIdentifier(IdentifierTree t, Void v) { if (e instanceof VariableElement && e.equals(trees.getElement(getCurrentPath()))) use(getCurrentPath()); return super.visitIdentifier(t, v); }
                @Override public Void visitMethodInvocation(MethodInvocationTree t, Void v) { if (e.equals(trees.getElement(getCurrentPath()))) use(getCurrentPath()); return super.visitMethodInvocation(t, v); }
            }.scan(u, null);
        }
        List<Edit> out = new ArrayList<>(), imports = new ArrayList<>();
        for (Element e : all) {
            TreePath p = same(declared(e), narrow) ? trees.getPath(e) : null;
            String f = p == null ? null : file(p.getCompilationUnit());
            String n = f == null ? null : nameIn(f, wide, imports);
            Edit d = n == null ? null : retype(e, n);
            if (d == null) return null;
            if (!out.contains(d)) out.add(d);
        }
        out.addAll(imports);
        return out;
    }
    /** What was given to a constructor that does not take it has a method that hands one over ready made. */
    static void given(List<Way> out, String f, CompilationUnitTree u, TreePath c, TreePath a) {
        TypeMirror need = type(new TreePath(c, ((NewClassTree) c.getLeaf()).getIdentifier()));
        List<TreePath> from = new ArrayList<>(List.of(a));
        if (a.getLeaf() instanceof MethodInvocationTree i && i.getMethodSelect() instanceof MemberSelectTree s) from.add(new TreePath(new TreePath(a, s), s.getExpression()));
        for (TreePath g : from) {
            if (!(type(g) instanceof DeclaredType d) || !(g.getLeaf() instanceof IdentifierTree || g.getLeaf() instanceof MemberSelectTree || g.getLeaf() instanceof MethodInvocationTree)) continue;
            if (trees.getElement(g) instanceof TypeElement) continue;
            for (Element k : tree.getElements().getAllMembers((TypeElement) d.asElement())) {
                if (!(k instanceof ExecutableElement e) || e.getKind() != ElementKind.METHOD || !e.getParameters().isEmpty() || e.getModifiers().contains(Modifier.STATIC) || !e.getModifiers().contains(Modifier.PUBLIC)) continue;
                TypeMirror r = e.getReturnType();
                boolean wide = wider(r, need);
                if (!same(r, need) && !(wide && !Collections.disjoint(parts(simple(r)), parts(simple(need))))) continue;
                List<Edit> all = new ArrayList<>();
                if (wide) { Element to = into(c); TypeMirror t = declared(to); if (t == null) continue; if (!tree.getTypes().isAssignable(tree.getTypes().erasure(r), tree.getTypes().erasure(t))) { List<Edit> w = widen(to, r, need); if (w == null) continue; all.addAll(w); } }
                String call = of(f, u, g.getLeaf()) + "." + e.getSimpleName() + "()";
                all.add(new Edit(f, start(u, c.getLeaf()), end(u, c.getLeaf()), call));
                add(out, "gives", 1, call, all.toArray(new Edit[0]));
            }
        }
    }
    /** A call whose arguments fit no method. */
    static void call(List<Way> out, String f, CompilationUnitTree u, TreePath p, int pos) {
        TreePath c = up(p, MethodInvocationTree.class, NewClassTree.class);
        if (c == null) return;
        boolean made = c.getLeaf() instanceof NewClassTree;
        List<? extends ExpressionTree> args = made ? ((NewClassTree) c.getLeaf()).getArguments() : ((MethodInvocationTree) c.getLeaf()).getArguments();
        List<String> now = new ArrayList<>(args.stream().map(x -> of(f, u, x)).toList());
        int from, to;
        String all = texts.get(f);
        if (args.isEmpty()) {
            Tree name = made ? ((NewClassTree) c.getLeaf()).getIdentifier() : ((MethodInvocationTree) c.getLeaf()).getMethodSelect();
            from = to = all.indexOf("(", end(u, name)) + 1;
            if (from <= 0) return;
        } else { from = start(u, args.get(0)); to = end(u, args.get(args.size() - 1)); }
        // What the methods of that name take.
        List<ExecutableElement> takes = new ArrayList<>();
        String name = "";
        if (made) { TypeMirror t = type(new TreePath(c, ((NewClassTree) c.getLeaf()).getIdentifier())); if (t instanceof DeclaredType d) for (Element e : d.asElement().getEnclosedElements()) if (e.getKind() == ElementKind.CONSTRUCTOR) takes.add((ExecutableElement) e); }
        else {
            ExpressionTree s = ((MethodInvocationTree) c.getLeaf()).getMethodSelect();
            name = s instanceof MemberSelectTree m ? m.getIdentifier().toString() : s.toString();
            List<Element> owners = new ArrayList<>();
            if (s instanceof MemberSelectTree m) { TypeMirror t = type(new TreePath(new TreePath(c, s), m.getExpression())); if (t instanceof DeclaredType d) owners.add(d.asElement()); }
            else for (TreePath q = c; q != null; q = q.getParentPath()) if (q.getLeaf() instanceof ClassTree) owners.add(trees.getElement(q));
            for (Element o : owners) if (o instanceof TypeElement t) for (Element e : tree.getElements().getAllMembers(t)) if (e.getKind() == ElementKind.METHOD && e.getSimpleName().contentEquals(name)) takes.add((ExecutableElement) e);
        }
        if (!made && ((MethodInvocationTree) c.getLeaf()).getMethodSelect() instanceof IdentifierTree i) library(out, f, u, new TreePath(c, i), name, true);
        // What the run's own stand-in gives does not fit, and the library's method of that name would.
        for (ExpressionTree x : args) if (x instanceof MethodInvocationTree i && i.getMethodSelect() instanceof IdentifierTree n && fresh.contains(f + " " + n.getName())) library(out, f, u, new TreePath(new TreePath(c, i), n), n.getName().toString(), true);
        if (made) for (ExpressionTree x : args) given(out, f, u, c, new TreePath(c, x));
        // An object made without the one thing it was to hold compiles and is empty (nemotron excel-focus-r2: a table of texts
        // without its texts, said to be the fix, and every row was lost).
        if (!made || now.size() > 1 || args.stream().allMatch(x -> x instanceof LiteralTree)) for (int i = 0; i < now.size(); i++) { List<String> x = new ArrayList<>(now); String gone = x.remove(i); add(out, "extra", 2, gone, new Edit(f, from, to, String.join(", ", x))); }
        for (int i = 0; i < now.size(); i++) for (int j = i + 1; j < now.size(); j++) { List<String> x = new ArrayList<>(now); Collections.swap(x, i, j); add(out, "order", 2, now.get(i) + " and " + now.get(j), new Edit(f, from, to, String.join(", ", x))); }
        Set<String> wanted = new HashSet<>();
        for (ExecutableElement e : takes) for (VariableElement v : e.getParameters()) wanted.add(simple(v.asType()).replaceAll("<.*", ""));
        for (VariableElement v : inScope(c, pos)) {
            // A variable whose own type does not exist fits everywhere: javac says nothing about it, and that is no fix
            // (excel-focus-r1 T9: new XSSFReader(sheetReader, fis2) was said to compile; there is no such constructor).
            if (v.asType().getKind() == TypeKind.ERROR) continue;
            boolean fits = takes.isEmpty();
            for (ExecutableElement e : takes) for (VariableElement w : e.getParameters()) { try { fits |= tree.getTypes().isAssignable(v.asType(), w.asType()); } catch (RuntimeException x) { fits = true; } }
            if (!fits || now.contains(v.getSimpleName().toString())) continue;
            for (int i = 0; i <= now.size(); i++) { List<String> x = new ArrayList<>(now); x.add(i, v.getSimpleName().toString()); boolean own = false;
                for (ExecutableElement e : takes) own |= e.getParameters().size() == x.size() && e.getParameters().get(i).getSimpleName().contentEquals(v.getSimpleName());
                add(out, "missing", own ? 2 : 4, v.getSimpleName().toString(), new Edit(f, from, to, String.join(", ", x))); }
        }
        // One argument of the wrong type, against each method with as many.
        for (int i = 0; i < args.size(); i++) {
            TreePath a = new TreePath(c, args.get(i));
            for (ExecutableElement e : takes) if (e.getParameters().size() == args.size()) {
                String want = simple(e.getParameters().get(i).asType());
                if (want.equals(simple(type(a)))) continue;
                convert(out, f, u, a, null, want);
                add(out, "declare", 3, simple(type(a)), retype(e.getParameters().get(i), simple(type(a))));
            }
        }
    }
    /** Classes whose static members code uses by name: what every Java program has, and the packages the project's sources
     *  import from. */
    static final List<String> HOMES = List.of("java.lang", "java.util", "java.util.stream", "java.util.function", "java.util.concurrent", "java.nio.file", "java.nio.charset", "java.time", "java.time.temporal", "java.time.format", "java.math", "java.text");
    static Map<String, List<Element>> statics;
    /** The methods written in this run, as file and name: one that stands in for a library's is not one to build on. */
    static Set<String> fresh = Set.of();
    static List<Element> statics(String name) {
        if (statics == null) {
            statics = new HashMap<>();
            Set<String> packs = new LinkedHashSet<>(HOMES);
            for (CompilationUnitTree c : units.values()) for (ImportTree i : c.getImports()) { String q = i.getQualifiedIdentifier().toString().replaceFirst("\\.[A-Z*].*$", ""); if (q.contains(".")) packs.add(q); }
            for (String k : packs) for (javax.tools.StandardLocation l : List.of(StandardLocation.PLATFORM_CLASS_PATH, StandardLocation.CLASS_PATH)) try {
                for (JavaFileObject o : files.list(l, k, EnumSet.of(JavaFileObject.Kind.CLASS), false)) {
                    String n = files.inferBinaryName(l, o);
                    if (n == null || n.contains("$") || n.endsWith("-info")) continue;
                    TypeElement e;
                    try { e = tree.getElements().getTypeElement(n); } catch (RuntimeException x) { continue; }
                    if (e == null || !e.getModifiers().contains(Modifier.PUBLIC) || trees.getTree(e) != null) continue;
                    for (Element m : e.getEnclosedElements()) if (m.getModifiers().contains(Modifier.STATIC) && (m.getModifiers().contains(Modifier.PUBLIC)) && (m.getKind() == ElementKind.METHOD || m.getKind() == ElementKind.FIELD || m.getKind() == ElementKind.ENUM_CONSTANT) && !tree.getElements().isDeprecated(m)) statics.computeIfAbsent(m.getSimpleName().toString(), z -> new ArrayList<>()).add(m);
                }
            } catch (java.io.IOException x) { }
        }
        return statics.getOrDefault(name, List.of());
    }
    /** The classes Java brings along, by their simple name. Listed once, none of them loaded. */
    static Map<String, List<String>> classes;
    static List<String> classes(String name) {
        if (classes == null) {
            classes = new HashMap<>();
            Set<String> packs = new LinkedHashSet<>();
            for (CompilationUnitTree c : units.values()) for (ImportTree i : c.getImports()) { String q = i.getQualifiedIdentifier().toString().replaceFirst("\\.[A-Z*].*$", ""); if (q.contains(".") && !q.startsWith("java.")) packs.add(q); }
            try {
                for (String top : List.of("java", "javax")) for (JavaFileObject o : files.list(StandardLocation.PLATFORM_CLASS_PATH, top, EnumSet.of(JavaFileObject.Kind.CLASS), true)) { String n = files.inferBinaryName(StandardLocation.PLATFORM_CLASS_PATH, o); if (n != null && !n.contains("$")) classes.computeIfAbsent(n.substring(n.lastIndexOf('.') + 1), z -> new ArrayList<>()).add(n); }
                for (String k : packs) for (JavaFileObject o : files.list(StandardLocation.CLASS_PATH, k, EnumSet.of(JavaFileObject.Kind.CLASS), false)) { String n = files.inferBinaryName(StandardLocation.CLASS_PATH, o); if (n != null && !n.contains("$")) classes.computeIfAbsent(n.substring(n.lastIndexOf('.') + 1), z -> new ArrayList<>()).add(n); }
            } catch (java.io.IOException x) { }
        }
        return classes.getOrDefault(name, List.of());
    }
    /** A class used without its import. */
    static void bring(List<Way> out, String f, CompilationUnitTree u, String name) {
        int last = -1;
        for (ImportTree i : u.getImports()) { String q = i.getQualifiedIdentifier().toString(); if (!i.isStatic() && q.endsWith("." + name)) return; last = end(u, i); }
        if (last < 0) last = u.getPackageName() == null ? -1 : texts.get(f).indexOf(";", end(u, u.getPackageName())) + 1;
        int at = last < 0 ? 0 : texts.get(f).indexOf("\n", last) + 1;
        for (String n : classes(name)) {
            String pack = n.substring(0, n.lastIndexOf('.'));
            TypeElement e = tree.getElements().getTypeElement(n);
            if (e != null && e.getModifiers().contains(Modifier.PUBLIC)) add(out, "bring", HOMES.contains(pack) || pack.equals("java.io") || !pack.startsWith("java") ? 1 : 3, n, new Edit(f, at, at, "import " + n + ";\n"));
        }
    }
    /** Whether a class of this place has a method of that name itself. */
    static boolean ownMethod(TreePath p, String name) {
        for (TreePath q = p; q != null; q = q.getParentPath()) if (q.getLeaf() instanceof ClassTree && trees.getElement(q) instanceof TypeElement t) for (Element e : tree.getElements().getAllMembers(t)) if (e.getKind() == ElementKind.METHOD && e.getSimpleName().contentEquals(name)) return true;
        return false;
    }
    static boolean takes(Element m, int count) { return !(m instanceof ExecutableElement x) || x.getParameters().size() == count || (x.isVarArgs() && count >= x.getParameters().size() - 1); }
    static String home(Element m) { return ((TypeElement) m.getEnclosingElement()).getQualifiedName().toString(); }
    /** How near a class is to this file: 0 its members or it are used here, 1 another file of the project imports it, 2 neither. */
    static int nearHome(CompilationUnitTree u, String f, String home) {
        String s = home.substring(home.lastIndexOf('.') + 1);
        if (Pattern.compile("(?<![\\w.])" + s + "\\s*(?:\\.|::)|^import\\s+(?:static\\s+)?" + Pattern.quote(home) + "\\b", Pattern.MULTILINE).matcher(texts.get(f)).find()) return 0;
        for (String t : texts.values()) if (Pattern.compile("^import\\s+(?:static\\s+)?" + Pattern.quote(home) + "\\b", Pattern.MULTILINE).matcher(t).find()) return 1;
        return 2;
    }
    record Bare(TreePath path, String name, int from, int to, int count) { }
    /** The edits that say whose member a bare name is: the class in front and its import, or a static import where the file
     *  takes that class's members so. */
    static List<Edit> owned(String f, CompilationUnitTree u, String home, List<Bare> of, List<Edit> before) {
        List<Edit> all = new ArrayList<>(before);
        int last = -1;
        boolean direct = false, has = home.startsWith("java.lang.") && home.lastIndexOf('.') == 9;
        String simple = home.substring(home.lastIndexOf('.') + 1), pack = home.substring(0, home.lastIndexOf('.'));
        for (ImportTree i : u.getImports()) {
            String q = i.getQualifiedIdentifier().toString();
            direct |= i.isStatic() && q.startsWith(home + ".");
            has |= !i.isStatic() && (q.equals(home) || q.equals(pack + ".*"));
            if (!i.isStatic() && !q.equals(home) && q.endsWith("." + simple)) return null;
            last = end(u, i);
        }
        if (last < 0) last = u.getPackageName() == null ? -1 : texts.get(f).indexOf(";", end(u, u.getPackageName())) + 1;
        int at = last < 0 ? 0 : texts.get(f).indexOf("\n", last) + 1;
        if (direct) for (Bare b : of) { Edit e = new Edit(f, at, at, "import static " + home + "." + b.name + ";\n"); if (!all.contains(e)) all.add(e); }
        else {
            if (!has) { Edit e = new Edit(f, at, at, "import " + home + ";\n"); if (!all.contains(e)) all.add(e); }
            for (Bare b : of) all.add(new Edit(f, b.from, b.from, simple + "."));
        }
        return all;
    }
    /** A library's static member called by its name alone: the class that has it in front. Calls inside one another are put
     *  right together, since javac names only the innermost (nemotron tiers-r10-java-billing: "groupingBy", "counting" and
     *  "toMap" without "Collectors.", answered for 40 turns with "declare it yourself"). */
    static void library(List<Way> out, String f, CompilationUnitTree u, TreePath p, String was, boolean called) {
        if (called && ownMethod(p, was) && !fresh.contains(f + " " + was)) return;
        boolean own = called && ownMethod(p, was);
        List<Bare> bare = new ArrayList<>();
        TreePath s = p;
        while (s.getParentPath() != null && !(s.getLeaf() instanceof StatementTree)) s = s.getParentPath();
        Tree statement = s.getLeaf();
        new TreePathScanner<Void, Void>() {
            @Override public Void visitMethodInvocation(MethodInvocationTree m, Void v) {
                if (m.getMethodSelect() instanceof IdentifierTree i && start(u, i) >= 0) {
                    String n = i.getName().toString();
                    TreePath q = new TreePath(getCurrentPath(), i);
                    boolean imported = u.getImports().stream().anyMatch(k -> k.isStatic() && k.getQualifiedIdentifier().toString().endsWith("." + n));
                    if (!n.equals("super") && !n.equals("this") && ((n.equals(was) && called) || (!imported && !ownMethod(q, n)))) bare.add(new Bare(q, n, start(u, i), end(u, i), m.getArguments().size()));
                }
                return super.visitMethodInvocation(m, v);
            }
        }.scan(u, null);
        int a = start(u, p.getLeaf());
        Bare mine = called ? bare.stream().filter(b -> b.from == a).findFirst().orElse(null) : new Bare(p, was, a, end(u, p.getLeaf()), -1);
        if (mine == null) return;
        Map<String, Integer> homes = new LinkedHashMap<>();
        for (Element m : statics(was)) if ((m instanceof ExecutableElement) == called && takes(m, mine.count)) homes.putIfAbsent(home(m), nearHome(u, f, home(m)));
        // Integer.max is there to be passed on; who calls max(a, b) means Math's.
        if (homes.containsKey("java.lang.Math")) homes.keySet().removeIf(h -> h.matches("java\\.lang\\.(?:Integer|Long|Double|Float|Short|StrictMath)"));
        List<String> order = new ArrayList<>(homes.keySet());
        order.sort(Comparator.comparingInt((String h) -> homes.get(h)).thenComparingInt(h -> h.startsWith("java.") ? 0 : 1));
        // A name very many classes have says nothing about which one is meant.
        int near = order.isEmpty() ? 2 : homes.get(order.get(0));
        if (order.stream().filter(h -> homes.get(h) == near).count() > 12) {
            if (!own) out.add(new Way("many", 9, was + " " + String.join(" ", order.subList(0, 6)), List.of()));
            return;
        }
        for (String h : order.subList(0, Math.min(order.size(), 12))) {
            List<Bare> with = new ArrayList<>();
            for (Bare b : bare) if (b == mine || (!b.name.equals(was) || b.count >= 0) && statics(b.name).stream().anyMatch(m -> m instanceof ExecutableElement && home(m).equals(h) && takes(m, b.count)) && (!own || b.name.equals(was) || !ownMethod(b.path, b.name))) with.add(b);
            if (!called) with.add(mine);
            List<Edit> edits = owned(f, u, h, with, List.of());
            // The other bare names of the same statement, where one class alone has each.
            if (edits != null) for (Bare b : bare) if (!with.contains(b) && b.from >= start(u, statement) && b.to <= end(u, statement)) {
                List<String> one = statics(b.name).stream().filter(m -> m instanceof ExecutableElement && takes(m, b.count)).map(KronyxFix::home).distinct().toList();
                if (one.size() == 1) { List<Edit> more = owned(f, u, one.get(0), List.of(b), edits); if (more != null) edits = more; }
            }
            if (edits != null) add(out, own ? "hides" : "library", own ? 0 : 1 + homes.get(h), h + " " + was, edits.toArray(new Edit[0]));
        }
    }
    /** Whether the name at this place is found once the edits are made, whatever else is still wrong around it. */
    static boolean found(Err e, List<Edit> edits) {
        for (Err x : compile(with(edits))) if (x.file.equals(e.file) && (x.code.contains("cant.resolve") || x.code.contains("cant.apply")) && Math.abs(back(x, edits) - e.pos) < 1) return false;
        return true;
    }
    /** A name nothing declares. */
    /** A method another class of the project has: called on that class. One that is not static becomes so, in the same fix; the
     *  compiler refuses that when it uses anything of an object. */
    static void elsewhere(List<Way> out, String f, TreePath p, String was, int count, int at) {
        for (CompilationUnitTree c : units.values()) new TreePathScanner<Void, Void>() {
            @Override public Void visitMethod(MethodTree m, Void v) {
                TreePath here = getCurrentPath(), home = up(here, ClassTree.class);
                if (m.getName().contentEquals(was) && m.getParameters().size() == count && home != null && trees.getElement(home) instanceof TypeElement e && !e.getSimpleName().isEmpty()) {
                    Edit call = new Edit(f, at, at, e.getSimpleName() + ".");
                    if (m.getModifiers().getFlags().contains(Modifier.STATIC)) add(out, "elsewhere", 1, e.getSimpleName() + "." + was, call);
                    else {
                        List<Way> one = new ArrayList<>();
                        words(one, here, "static");
                        for (VariableElement x : inScope(p, at)) if (x.asType() instanceof DeclaredType d && d.asElement() == e) add(out, "object", 1, x.getSimpleName() + "." + was, new Edit(f, at, at, x.getSimpleName() + "."));
                        for (Way w : one) if (w.kind.equals("word") && w.what.equals("static")) { List<Edit> both = new ArrayList<>(w.edits); both.add(call); add(out, "static", 1, was, both.toArray(new Edit[0])); }
                    }
                }
                return super.visitMethod(m, v);
            }
        }.scan(c, null);
    }
    static void name(List<Way> out, String f, CompilationUnitTree u, TreePath p, int pos) {
        Tree x = p.getLeaf();
        boolean called = p.getParentPath() != null && p.getParentPath().getLeaf() instanceof MethodInvocationTree c && c.getMethodSelect() == x;
        if (x instanceof MemberSelectTree m) {
            TypeMirror t = type(new TreePath(p, m.getExpression()));
            String was = m.getIdentifier().toString();
            int b = end(u, x), a = b - was.length();
            if (a < 0 || !texts.get(f).substring(a, b).equals(was)) return;
            int past = called ? end(u, p.getParentPath().getLeaf()) : b;
            boolean empty = called && ((MethodInvocationTree) p.getParentPath().getLeaf()).getArguments().isEmpty();
            if (was.matches("length|size|count|getLength|getSize")) for (String w : List.of("length", "length()", "size()")) if (!called || empty) add(out, "member", 1, w, new Edit(f, a, past, w));
            // Only streams of plain numbers add up. The widest that fits the place comes first, so that no total is cut.
            if (empty && was.matches("sum|average|max|min") && t instanceof DeclaredType s && s.asElement().getSimpleName().contentEquals("Stream") && s.getTypeArguments().size() == 1) {
                String of = simple(s.getTypeArguments().get(0));
                List<String> to = of.matches("Double|Float") ? List.of("Double") : of.matches("Integer|Long|Short") ? List.of("Long", "Int") : List.of();
                MemberSelectTree q = m.getExpression() instanceof MethodInvocationTree i && i.getMethodSelect() instanceof MemberSelectTree k && k.getIdentifier().contentEquals("map") ? k : null;
                for (String w : to) {
                    int cost = w.equals("Int") ? 3 : 1, z = end(u, q == null ? m.getExpression() : q);
                    add(out, "mend", cost, w, q == null ? new Edit(f, z, z, ".mapTo" + w + "(" + of + "::" + w.toLowerCase() + "Value)") : new Edit(f, z - 3, z, "mapTo" + w));
                }
            }
            if (t instanceof DeclaredType d && d.asElement() instanceof TypeElement e) {
                List<Element> all = new ArrayList<>(tree.getElements().getAllMembers(e));
                String bare = was.replaceFirst("^(?:get|is)(?=[A-Z])", "");
                all.removeIf(k -> k.getKind() == ElementKind.CONSTRUCTOR || (!near(was, k.getSimpleName().toString()) && !near(bare, k.getSimpleName().toString().replaceFirst("^(?:get|is)(?=[A-Z])", ""))));
                all.sort(Comparator.comparingInt(k -> Math.min(far(was, k.getSimpleName().toString()), far(bare, k.getSimpleName().toString()))));
                Set<String> tried = new LinkedHashSet<>();
                for (Element k : all) if (tried.size() < 8) { String n = k.getSimpleName().toString(); if (tried.add(n + k.getKind())) { int off = Math.min(far(was, n), far(bare, n.replaceFirst("^(?:get|is)(?=[A-Z])", ""))); add(out, "member", (off <= 2 ? 2 : 4) + (called && !(k instanceof ExecutableElement) ? 2 : 0), n, k instanceof ExecutableElement ? new Edit(f, a, b, called ? n : n + "()") : new Edit(f, a, empty ? past : b, n)); } }
                // Nothing alike: the project's own type has few methods, so each that fits is one to look at.
                if (all.isEmpty() && trees.getTree(e) != null) for (Element k : e.getEnclosedElements()) if (k instanceof ExecutableElement q && q.getKind() == ElementKind.METHOD && !q.getModifiers().contains(Modifier.PRIVATE)) add(out, "member", 5, q.getSimpleName().toString(), new Edit(f, a, b, called ? q.getSimpleName().toString() : q.getSimpleName() + "()"));
            }
            return;
        }
        if (!(x instanceof IdentifierTree id)) return;
        String was = id.getName().toString();
        int a = start(u, x), b = end(u, x);
        // A constant: UTF_8, ROUND_UP, PI.
        if (!called && was.matches("[A-Z][A-Z0-9_]+") && !(p.getParentPath().getLeaf() instanceof CaseTree)) library(out, f, u, p, was, false);
        if (called) {
            add(out, "new", 1, was, new Edit(f, a, a, "new "));
            elsewhere(out, f, p, was, ((MethodInvocationTree) p.getParentPath().getLeaf()).getArguments().size(), a);
            library(out, f, u, p, was, true);
            for (TreePath q = p; q != null; q = q.getParentPath()) if (q.getLeaf() instanceof ClassTree && trees.getElement(q) instanceof TypeElement e) for (Element k : e.getEnclosedElements()) if (k.getKind() == ElementKind.METHOD && near(was, k.getSimpleName().toString())) add(out, "name", 2, k.getSimpleName().toString(), new Edit(f, a, b, k.getSimpleName().toString()));
            return;
        }
        // A class name one slip away from one every program may use, or from one of the project's.
        if (was.length() > 3 && Character.isUpperCase(was.charAt(0))) {
            for (String n : COMMON) if (far(was, n) == 1) add(out, "mend", 1, n, new Edit(f, a, b, n));
            Set<String> own = new LinkedHashSet<>();
            for (CompilationUnitTree c : units.values()) new TreeScanner<Void, Void>() { @Override public Void visitClass(ClassTree t, Void v) { own.add(t.getSimpleName().toString()); return super.visitClass(t, v); } }.scan(c, null);
            for (String n : own) if (!n.isEmpty() && far(was, n) == 1) add(out, "name", 2, n, new Edit(f, a, b, n));
        }
        for (VariableElement v : inScope(p, pos)) if (near(was, v.getSimpleName().toString())) add(out, "name", 2, v.getSimpleName().toString(), new Edit(f, a, b, v.getSimpleName().toString()));
        TreePath k = up(p, ClassTree.class);
        if (k == null || sameMethod(out, f, u, p, was, pos)) return;
        // Declared inside another method only: one field both can use.
        List<VariableTree> own = new ArrayList<>();
        new TreeScanner<Void, Void>() {
            @Override public Void visitClass(ClassTree c, Void v) { return c == k.getLeaf() ? super.visitClass(c, v) : null; }
            @Override public Void visitBlock(BlockTree c, Void v) { for (StatementTree s : c.getStatements()) if (s instanceof VariableTree d && d.getName().contentEquals(was)) own.add(d); return super.visitBlock(c, v); }
        }.scan(k.getLeaf(), null);
        if (own.size() == 1 && own.get(0).getInitializer() != null && own.get(0).getType() != null) {
            VariableTree d = own.get(0);
            int head = -1;
            for (Tree m : ((ClassTree) k.getLeaf()).getMembers()) if (start(u, m) >= 0 && (head < 0 || start(u, m) < head) && !(m instanceof MethodTree q && end(u, q) < 0)) head = start(u, m);
            int name = texts.get(f).indexOf(was, end(u, d.getType()));
            if (head >= 0 && name >= 0) add(out, "field", 3, of(f, u, d.getType()) + " " + was, new Edit(f, head, head, "static " + of(f, u, d.getType()) + " " + was + " = " + of(f, u, d.getInitializer()) + ";\n\n    "), new Edit(f, start(u, d), name, ""));
        }
    }
    /** A variable of the method the name stands in, declared further down or in another of its blocks: the declaration goes up,
     *  or this block gets its own. A field would share it with code that has nothing to do with it (nemotron adv-focus-r43
     *  T13: three fields for three declarations that stood ten lines below their use). False when the method has none. */
    static boolean sameMethod(List<Way> out, String f, CompilationUnitTree u, TreePath p, String was, int pos) {
        TreePath m = up(p, MethodTree.class);
        if (m == null) return false;
        List<TreePath> found = new ArrayList<>(), uses = new ArrayList<>();
        new TreePathScanner<Void, Void>() {
            @Override public Void visitClass(ClassTree c, Void v) { return null; }
            @Override public Void visitVariable(VariableTree d, Void v) { if (d.getName().contentEquals(was) && (getCurrentPath().getParentPath().getLeaf() instanceof BlockTree || getCurrentPath().getParentPath().getLeaf() instanceof EnhancedForLoopTree)) found.add(getCurrentPath()); return super.visitVariable(d, v); }
            @Override public Void visitIdentifier(IdentifierTree i, Void v) { if (i.getName().contentEquals(was)) uses.add(getCurrentPath()); return null; }
        }.scan(m, null);
        if (found.isEmpty()) return false;
        List<TreePath> below = found.stream().filter(d -> { Tree b = d.getParentPath().getLeaf(); return b instanceof BlockTree && start(u, b) <= pos && pos < end(u, b) && start(u, d.getLeaf()) > pos; }).toList();
        String t = texts.get(f);
        if (below.size() == 1) {
            TreePath d = below.get(0);
            Tree block = d.getParentPath().getLeaf();
            String said = of(f, u, d.getLeaf());
            int at = Integer.MAX_VALUE;
            for (TreePath q : uses) if (start(u, q.getLeaf()) >= start(u, block) && start(u, q.getLeaf()) < start(u, d.getLeaf())) { TreePath s = q; while (s != null && s.getParentPath().getLeaf() != block) s = s.getParentPath(); if (s != null) at = Math.min(at, start(u, s.getLeaf())); }
            if (at == Integer.MAX_VALUE || said.contains("\n")) return true;
            String indent = t.substring(t.lastIndexOf('\n', at) + 1, at);
            if (indent.isBlank()) add(out, "move", 1, was, new Edit(f, at, at, said + "\n" + indent), new Edit(f, start(u, d.getLeaf()), end(u, d.getLeaf()), ""));
            return true;
        }
        if (below.isEmpty() && p.getParentPath().getLeaf() instanceof AssignmentTree a && a.getVariable() == p.getLeaf() && p.getParentPath().getParentPath().getLeaf() instanceof ExpressionStatementTree s) {
            Set<String> types = new LinkedHashSet<>();
            for (TreePath d : found) if (((VariableTree) d.getLeaf()).getType() != null && start(u, ((VariableTree) d.getLeaf()).getType()) >= 0) types.add(of(f, u, ((VariableTree) d.getLeaf()).getType()));
            if (types.size() == 1) add(out, "own", 1, was, new Edit(f, start(u, s), start(u, s), types.iterator().next() + " "));
        }
        return true;
    }
    /** Whether a type above the method's class is one javac did not find: what the method overrides cannot be told then. */
    static boolean unknownAbove(TreePath p) {
        TreePath c = up(p, ClassTree.class);
        if (c == null) return false;
        List<Tree> above = new ArrayList<>(((ClassTree) c.getLeaf()).getImplementsClause());
        if (((ClassTree) c.getLeaf()).getExtendsClause() != null) above.add(((ClassTree) c.getLeaf()).getExtendsClause());
        for (Tree t : above) { TypeMirror m = type(new TreePath(c, t)); if (m == null || m.getKind() == TypeKind.ERROR) return true; }
        if (c.getParentPath() != null && c.getParentPath().getLeaf() instanceof NewClassTree n) { TypeMirror m = type(new TreePath(c.getParentPath(), n.getIdentifier())); return m == null || m.getKind() == TypeKind.ERROR; }
        return false;
    }
    static final List<String> MODS = List.of("public", "protected", "private", "static", "final", "abstract", "native", "default");
    /** A declaration with one word in front of it more or less. */
    static void words(List<Way> out, TreePath p, String... more) {
        if (p == null) return;
        CompilationUnitTree u = p.getCompilationUnit();
        String f = file(u);
        Tree t = p.getLeaf();
        ModifiersTree m = t instanceof VariableTree v ? v.getModifiers() : t instanceof MethodTree x ? x.getModifiers() : t instanceof ClassTree c ? c.getModifiers() : null;
        if (f == null || m == null || start(u, t) < 0) return;
        String all = texts.get(f);
        int from = start(u, m), to = end(u, m);
        if (from >= 0 && to > from) {
            for (AnnotationTree a : m.getAnnotations()) { int e = end(u, a); while (e < all.length() && Character.isWhitespace(all.charAt(e))) e++; if (of(f, u, a).equals("@Override") && !unknownAbove(p)) add(out, "word-out", 3, "@Override", new Edit(f, start(u, a), e, "")); }
            Matcher w = Pattern.compile("(?<![\\w@])(\\w+)\\s+").matcher(all).region(from, Math.min(all.length(), to + 1));
            while (w.find()) if (MODS.contains(w.group(1))) {
                add(out, "word-out", 2, w.group(1), new Edit(f, w.start(), w.end(), ""));
                if (List.of("private", "protected").contains(w.group(1))) for (String k : more) if (k.equals("public")) add(out, "word", 2, k, new Edit(f, w.start(1), w.end(1), k));
            }
        }
        int head = start(u, t);
        for (AnnotationTree a : m.getAnnotations()) head = Math.max(head, end(u, a));
        while (head < all.length() && Character.isWhitespace(all.charAt(head))) head++;
        Matcher access = Pattern.compile("(?:public|private|protected)\\s+").matcher(all).region(head, all.length());
        int after = access.lookingAt() ? access.end() : head;
        for (String k : more) add(out, "word", 1, k, new Edit(f, k.equals("static") ? after : head, k.equals("static") ? after : head, k + " "));
    }
    /** What would hold an interface's place. */
    static final Map<String, List<String>> MADE = Map.of("List", List.of("ArrayList"), "Collection", List.of("ArrayList"), "Map", List.of("HashMap", "LinkedHashMap", "TreeMap"), "Set", List.of("HashSet", "LinkedHashSet", "TreeSet"), "Queue", List.of("ArrayDeque"), "Deque", List.of("ArrayDeque"), "SortedMap", List.of("TreeMap"), "SortedSet", List.of("TreeSet"));
    static void declaration(List<Way> out, Err e, CompilationUnitTree u, TreePath p) {
        String c = e.code;
        TreePath here = up(p, MethodTree.class, ClassTree.class, VariableTree.class);
        if (c.contains("weaker.access")) words(out, here, "public");
        else if (c.contains("intf.meth.cant.have.body")) words(out, here, "default", "static");
        else if (c.contains("abstract.meth.cant") || c.contains("native.meth.cant") || c.contains("illegal.combination") || c.contains("mod.not.allowed") || c.contains("static.methods.cannot.be.annotated") || c.contains("method.does.not.override") || c.contains("should.be.in.file")) words(out, here);
        else if (c.contains("cant.assign.val") || c.contains("final.parameter") || c.contains("might.already") || c.contains("assigned.in.loop") || c.contains("non-static")) {
            Element x = trees.getElement(p);
            if (x == null && p.getLeaf() instanceof MethodInvocationTree i) x = trees.getElement(new TreePath(p, i.getMethodSelect()));
            TreePath d = x == null ? null : trees.getPath(x);
            if (d != null) words(out, d, c.contains("non-static") ? new String[] { "static" } : new String[0]);
        } else if (c.contains("encl.instance") || c.contains("encl.class.required")) {
            TypeMirror t = p.getLeaf() instanceof NewClassTree n ? type(new TreePath(p, n.getIdentifier())) : null;
            if (t instanceof DeclaredType d && trees.getPath(d.asElement()) != null) words(out, trees.getPath(d.asElement()), "static");
        }
        if (c.contains("method.does.not.override")) {
            TreePath k = up(p, ClassTree.class), m = up(p, MethodTree.class);
            if (m != null && k != null && trees.getElement(k) instanceof TypeElement o) {
                String was = ((MethodTree) m.getLeaf()).getName().toString();
                int a = texts.get(e.file).indexOf(was + "(", start(u, m.getLeaf()));
                if (a >= 0) for (Element q : tree.getElements().getAllMembers(o)) if (q instanceof ExecutableElement x && q.getEnclosingElement() != o && near(was, q.getSimpleName().toString())) add(out, "name", 1, q.getSimpleName().toString(), new Edit(e.file, a, a + was.length(), q.getSimpleName().toString()));
            }
        }
        if (c.contains("intf.expected.here")) {
            TreePath k = up(p, ClassTree.class);
            String t = texts.get(e.file), old = c.contains("no.intf") ? "extends" : "implements", now = c.contains("no.intf") ? "implements" : "extends";
            int a = k == null ? -1 : t.lastIndexOf(old, e.pos);
            if (a >= 0 && a >= start(u, k.getLeaf())) add(out, "word", 1, now, new Edit(e.file, a, a + old.length(), now));
        }
        if (c.contains("abstract.cant.be.instantiated")) {
            TreePath n = up(p, NewClassTree.class);
            Tree id = n == null ? null : ((NewClassTree) n.getLeaf()).getIdentifier() instanceof ParameterizedTypeTree q ? q.getType() : ((NewClassTree) n.getLeaf()).getIdentifier();
            if (id != null) for (String k : MADE.getOrDefault(of(e.file, u, id).replaceFirst("^java\\.util\\.", ""), List.of())) for (String q : List.of("", "java.util.")) add(out, "word", q.isEmpty() ? 1 : 3, k, new Edit(e.file, start(u, id), end(u, id), q + k));
        }
        if (c.contains("import.requires.canonical")) { Matcher m = Pattern.compile("canonical name for (\\S+)").matcher(e.text); TreePath i = up(p, ImportTree.class); if (m.find() && i != null) { Tree q = ((ImportTree) i.getLeaf()).getQualifiedIdentifier(); add(out, "word", 1, m.group(1), new Edit(e.file, start(u, q), end(u, q), m.group(1))); } }
        if (c.contains("illegal.static.intf.meth.call")) { TreePath s = p.getLeaf() instanceof MethodInvocationTree i ? new TreePath(p, i.getMethodSelect()) : p; if (s.getLeaf() instanceof MemberSelectTree) { ExpressionTree x = ((MemberSelectTree) s.getLeaf()).getExpression(); add(out, "word", 1, "", new Edit(e.file, start(u, x), end(u, x), simple(type(new TreePath(s, x))).replaceAll("<.*", ""))); } }
    }
    /** A place where a statement can end: nothing more on the line, and no if or loop whose body this would cut off. */
    static boolean ends(String t, int p) {
        int to = t.indexOf('\n', p), from = t.lastIndexOf('\n', p - 1) + 1;
        return t.substring(p, to < 0 ? t.length() : to).replaceAll("//.*", "").isBlank() && !t.substring(from, p).matches("[\\s}]*(?:if|for|while|else|switch|try|do)\\b.*");
    }
    static int lineAt(String t, int p) { return (int) t.substring(0, p).chars().filter(c -> c == '\n').count() + 1; }
    static void syntax(List<Way> out, Err e) {
        String t = texts.get(e.file);
        int pos = Math.max(0, Math.min(t.length(), e.pos));
        int before = pos;
        while (before > 0 && Character.isWhitespace(t.charAt(before - 1))) before--;
        Matcher m = Pattern.compile("'([;(){}\\[\\],:]|->)'").matcher(e.text);
        Set<String> tokens = new LinkedHashSet<>();
        while (m.find()) tokens.add(m.group(1));
        tokens.addAll(List.of(")", ";", "]"));
        for (String k : tokens) for (int p : new TreeSet<>(List.of(before, pos))) if (!k.equals(";") || ends(t, p)) add(out, "syntax", 1, k, new Edit(e.file, p, p, k));
        // Only a sign that is one too many. Without a letter or digit "publi size()" and "000000000" parse as well.
        if (pos < t.length() && ";,(){}[]".indexOf(t.charAt(pos)) >= 0) add(out, "syntax-out", 2, t.substring(pos, pos + 1), new Edit(e.file, pos, pos + 1, ""));
        if (before > 0 && ";,(){}[]".indexOf(t.charAt(before - 1)) >= 0) add(out, "syntax-out", 2, t.substring(before - 1, before), new Edit(e.file, before - 1, before, ""));
        // Quotes as a word processor sets them.
        if (e.code.contains("illegal.char")) {
            List<Edit> all = new ArrayList<>();
            int from = t.lastIndexOf('\n', pos - 1) + 1, to = t.indexOf('\n', pos) < 0 ? t.length() : t.indexOf('\n', pos);
            for (int i = from; i < to; i++) { char k = t.charAt(i); if (k >= 0x201C && k <= 0x201F) all.add(new Edit(e.file, i, i + 1, "\"")); else if (k >= 0x2018 && k <= 0x201B) all.add(new Edit(e.file, i, i + 1, "'")); }
            if (!all.isEmpty()) add(out, "syntax", 1, "quotes", all.toArray(new Edit[0]));
        }
        // A word that is one too many: written twice, or where none can stand.
        if (e.code.contains("repeated.modifier") || e.code.contains("cant.declare.field.modifiers") || e.code.contains("illegal.start.of.expr")) {
            Matcher w = Pattern.compile("\\b(?:" + String.join("|", MODS) + ")\\s+").matcher(t).region(Math.max(0, t.lastIndexOf('\n', pos - 1) + 1), t.indexOf('\n', pos) < 0 ? t.length() : t.indexOf('\n', pos));
            while (w.find()) if (w.end() >= pos || e.code.contains("modifier")) add(out, "word-out", 2, w.group().trim(), new Edit(e.file, w.start(), w.end(), ""));
        }
    }
    /** Errors whose correction is a matter of form: the code of the message, what may be done with it ("mend": one right answer,
     *  the harness makes it; "fix": it may change what the program does, so it is offered), how likely, what stands on the
     *  line, and what belongs there. Each is compiled like every other way, so a line it does not fit is never offered. */
    static final String[][] LINES = {
        { "anon.class.impl.intf.no.args", "mend", "1", "(new\\s+[\\w.]+(?:<[^()]*>)?)\\([^()]*\\)(?=\\s*\\{)", "$1()" },
        { "call.to.super.not.allowed.in.enum.ctor", "mend", "1", "super\\s*\\([^;]*\\)\\s*;", "" },
        { "cannot.create.array.with", "mend", "1", "(new\\s+[\\w.]+)<[^\\[\\]()]*>(?=\\s*\\[)", "$1" },
        { "cannot.create.array.with", "mend", "1", "new\\s*<[^<>]*>\\s*(?=\\w)", "new " },
        { "generic.array.creation", "mend", "1", "(new\\s+[\\w.]+)<[^\\[\\]()]*>(?=\\s*\\[)", "$1" },
        { "cant.deref", "mend", "1", "(?<![\\w.])(\\w+)\\.toString\\(\\)", "String.valueOf($1)" },
        { "cant.deref", "mend", "1", "(?<![\\w.!])(\\w+)\\.equals\\(([^()]*)\\)", "$1 == $2" },
        { "cant.deref", "mend", "1", "!(\\w+)\\.equals\\(([^()]*)\\)", "$1 != $2" },
        { "cant.deref", "mend", "1", "(?<![\\w.])(\\w+)\\.compareTo\\(([^()]*)\\)", "Integer.compare($1, $2)" },
        { "cant.deref", "mend", "3", "(?<![\\w.])(\\w+)\\.compareTo\\(([^()]*)\\)", "Long.compare($1, $2)" },
        { "cant.deref", "mend", "5", "(?<![\\w.])(\\w+)\\.compareTo\\(([^()]*)\\)", "Double.compare($1, $2)" },
        { "cant.deref", "mend", "2", "(?<![\\w.])(\\w+)\\.(?:int|long|double)Value\\(\\)", "$1" },
        { "should.be.in.file", "mend", "1", "public\\s+(?=(?:(?:final|abstract|sealed)\\s+)*(?:class|record|enum|interface)\\b)", "" },
        { "enum.cant.be.generic", "mend", "1", "(enum\\s+\\w+)\\s*<[^{]*>", "$1" },
        { "generic.throwable", "mend", "1", "(class\\s+\\w+)\\s*<[^{]*?>(?=\\s+extends)", "$1" },
        { "foreach.not.applicable", "fix", "1", "for\\s*\\(\\s*int\\s+(\\w+)\\s*:\\s*([^{}]+?)\\)(\\s*\\{?\\s*)$", "for (int $1 = 0; $1 < $2; $1++)$3" },
        { "foreach.not.applicable", "fix", "1", "(:\\s*)([^{};]+?)(\\)\\s*\\{?\\s*)$", "$1$2.entrySet()$3" },
        { "foreach.not.applicable", "fix", "1", "(:\\s*)([^{};]+?)(\\)\\s*\\{?\\s*)$", "$1$2.toCharArray()$3" },
        { "foreach.not.applicable", "fix", "1", "(:\\s*)([^{};]+?)(\\)\\s*\\{?\\s*)$", "$1$2.toList()$3" },
        { "illegal.array.creation.both", "mend", "1", "(new\\s+[\\w.<>]+\\s*\\[)[^\\]]+(\\]\\s*\\{)", "$1$2" },
        { "illegal.digit.in.octal", "mend", "1", "(?<![\\w.])0+(\\d+)", "$1" },
        { "illegal.initializer.for.type", "fix", "1", "\\b([\\w.<>]+)(\\s+\\w+\\s*=\\s*\\{)", "$1[]$2" },
        { "illegal.parenthesized", "mend", "1", "\\((\\w[\\w.]*)\\)(?=\\s*\\.)", "$1" },
        { "illegal.underscore", "mend", "1", "(?<=\\d)_+(?!\\w)|(?<=\\W)_+(?=\\d)|(?<=\\.)_+|_+(?=\\.)", "" },
        { "instanceof.reifiable", "fix", "1", "(instanceof\\s+(?:final\\s+)?[\\w.]+)<[^<>]*(?:<[^<>]*>)?>", "$1<?>" },
        { "instanceof.reifiable", "fix", "1", "(instanceof\\s+(?:final\\s+)?[\\w.]+)<[^<>]*(?:<[^<>]*>)?>", "$1<?, ?>" },
        { "int.number.too.large", "mend", "1", "(?<![\\w.])(\\d[\\d_]*)(?![\\w.])", "$1L" },
        { "int.number.too.large", "mend", "2", "\\bint(\\s+\\w+\\s*=\\s*)(\\d[\\d_]*)(?=\\s*;)", "long$1$2L" },
        { "invalid.accessor.method.in.record", "mend", "1", "^(\\s*)(?=\\w)", "$1public " },
        { "not.stmt", "fix", "1", "^(\\s*)([\\w.\\[\\]]+)\\s*([-+*/])\\s*([^;=+-]+);", "$1$2 $3= $4;" },
        { "not.stmt", "fix", "1", "(->\\s*\\{\\s*)(?=[^;{}]+;\\s*\\})", "$1yield " },
        { "not.stmt", "fix", "1", "^(\\s*[\\w.\\[\\]]+)\\s*==\\s*", "$1 = " },
        { "override.meth.doesnt.throw", "mend", "1", "\\s*throws\\s+[\\w.,\\s]+(?=\\{)", " " },
        { "qualified.new.of.static", "mend", "1", "\\b[\\w.]+\\.new\\s+", "new " },
        { "old.array.syntax", "mend", "1", "\\b((?:\\w+\\.)*[\\w<>?]+)(\\.\\.\\.)?(\\s+)(\\w+)\\s*((?:\\[\\])+)", "$1$5$2$3$4" },
        { "repeated.interface", "mend", "1", "((?:implements|extends)\\b[^{]*?\\b(\\w+)\\b[^{]*?),\\s*\\2\\b", "$1" },
        { "restricted.type.not.allowed.array", "mend", "1", "\\bvar(\\s+\\w+)\\s*\\[\\]", "var$1" },
        { "restricted.type.not.allowed.compound", "mend", "1", "\\bvar\\s+(\\w+\\s*=[^,;]+),\\s*(\\w+\\s*=[^,;]+);", "var $1; var $2;" },
        { "return.outside.switch", "fix", "1", "\\breturn\\b(?=\\s+[^;\\s])", "yield" },
        { "no.switch.expression", "fix", "1", "\\byield\\b", "return" },
        { "break.outside.switch.loop", "fix", "1", "\\bbreak\\s*;", "return;" },
        { "cont.outside.loop", "fix", "1", "\\bcontinue\\s*;", "return;" },
        { "switch.case.unexpected.statement", "mend", "1", "->\\s*([^{}\\s][^{}]*;)\\s*$", "-> { $1 }" },
        { "try.with.resources.expr.needs.var", "mend", "1", "try\\s*\\(\\s*", "try (var opened = " },
        { "type.doesnt.take.params", "mend", "1", "(\\b\\w+)<[^<>]*(?:<[^<>]*>)?>", "$1" },
        { "unclosed.str.lit", "fix", "1", "([^;()\\s])(\\)*;)\\s*$", "$1\"$2" },
        { "undef.label", "fix", "1", "\\b(break|continue)\\s+\\w+", "$1" },
        { "pattern.expected", "fix", "1", "\\bcase\\s+([\\w.]+)\\s*(->|:)", "case $1 it $2" },
        { "type.var.may.not.be.followed", "fix", "1", "\\s*&\\s*[\\w.<>]+", "" },
        { "restricted.type.not.allowed.here", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*-?\\d+\\s*;)", "int$1" },
        { "restricted.type.not.allowed.here", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*-?\\d+\\.\\d+\\s*;)", "double$1" },
        { "restricted.type.not.allowed.here", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*\"[^\"]*\"\\s*;)", "String$1" },
        { "restricted.type.not.allowed.here", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*(?:true|false)\\s*;)", "boolean$1" },
        { "restricted.type.not.allowed.here", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*new\\s+([\\w.]+(?:<[\\w<>, .?]+>)?)\\s*\\()", "$2$1" },
        { "cant.infer.local.var", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*\\{)", "int[]$1" },
        { "cant.infer.local.var", "mend", "3", "\\bvar(\\s+\\w+\\s*=\\s*\\{)", "double[]$1" },
        { "cant.infer.local.var", "mend", "1", "\\bvar(\\s+\\w+\\s*=\\s*\\{)", "String[]$1" },
        { "empty.char.lit", "mend", "1", "''", "\"\"" },
        { "type.found.req", "mend", "1", "(?<=[<,])\\s*int\\s*(?=[>,])", "Integer" },
        { "type.found.req", "mend", "1", "(?<=[<,])\\s*char\\s*(?=[>,])", "Character" },
        { "type.found.req", "mend", "1", "(?<=[<,])\\s*long\\s*(?=[>,])", "Long" },
        { "type.found.req", "mend", "1", "(?<=[<,])\\s*double\\s*(?=[>,])", "Double" },
        { "type.found.req", "mend", "1", "(?<=[<,])\\s*boolean\\s*(?=[>,])", "Boolean" },
        { "type.found.req", "mend", "1", "(?<=[<,])\\s*float\\s*(?=[>,])", "Float" },
    };
    static void lines(List<Way> out, Err e) {
        String t = texts.get(e.file);
        int from = t.lastIndexOf('\n', Math.max(0, Math.min(t.length(), e.pos) - 1)) + 1, to = t.indexOf('\n', from) < 0 ? t.length() : t.indexOf('\n', from);
        String line = t.substring(from, to);
        for (String[] r : LINES) if (e.code.contains(r[0])) {
            Matcher m = Pattern.compile(r[3]).matcher(line);
            while (m.find()) {
                StringBuilder one = new StringBuilder();
                Matcher k = Pattern.compile(r[3]).matcher(line);
                k.find(m.start());
                k.appendReplacement(one, r[4]);
                add(out, r[1], Integer.parseInt(r[2]), r[4], new Edit(e.file, from + m.start(), from + m.end(), one.substring(k.start())));
                if (m.end() == m.start()) break;
            }
        }
        // Words the message itself names.
        Matcher w = Pattern.compile("modifier (\\w+) not allowed here").matcher(e.text);
        if (w.find()) { Matcher m = Pattern.compile("\\b" + w.group(1) + "\\s+").matcher(line); while (m.find()) add(out, "mend", 1, w.group(1), new Edit(e.file, from + m.start(), from + m.end(), "")); }
        w = Pattern.compile("Alternative (\\S+) is a subclass of alternative").matcher(e.text);
        if (w.find()) { String n = w.group(1).replaceAll("^.*\\.", ""); Matcher m = Pattern.compile("(?:[\\w.]*\\b" + n + "\\s*\\|\\s*)|(?:\\s*\\|\\s*[\\w.]*\\b" + n + "\\b)").matcher(line); while (m.find()) add(out, "mend", 1, n, new Edit(e.file, from + m.start(), from + m.end(), "")); }
        w = Pattern.compile("reference to (\\w+) is ambiguous\\s+both \\S+ (\\S+) in \\S+ and \\S+ (\\S+) in \\S+ match").matcher(e.text);
        Matcher i = Pattern.compile("(?m)^import ").matcher(t);
        if (w.find() && i.find()) for (int g = 2; g <= 3; g++) add(out, "fix", 1, w.group(g), new Edit(e.file, i.start(), i.start(), "import " + w.group(g) + ";\n"));
        if (e.code.contains("already.defined.single.import")) { add(out, "fix", 1, "", new Edit(e.file, from, to, "")); Matcher m = Pattern.compile("import [\\w.]*\\." + line.trim().replaceAll("^.*\\.|;$", "") + ";").matcher(t); while (m.find()) if (m.start() != from) add(out, "fix", 1, "", new Edit(e.file, m.start(), m.end(), "")); }
        if (e.code.contains("nonascii.digit")) { StringBuilder s = new StringBuilder(); for (char c : line.toCharArray()) s.append(c > 127 && Character.isDigit(c) ? Character.forDigit(Character.digit(c, 10), 10) : c); add(out, "mend", 1, "digits", new Edit(e.file, from, to, s.toString())); }
        if (e.code.contains("invalid.lambda.parameter")) { Matcher m = Pattern.compile("\\(([^()]*)\\)(?=\\s*->)").matcher(line); while (m.find()) add(out, "mend", 1, "types", new Edit(e.file, from + m.start(1), from + m.end(1), String.join(", ", Arrays.stream(m.group(1).split(",(?![^<]*>)")).map(x -> x.trim().replaceAll("^.*\\s", "")).toList()))); }
        // A method without a type: the one with which the fewest errors are left, which reads its return statements.
        if (e.code.contains("invalid.meth.decl")) {
            Matcher m = Pattern.compile("(\\w+)\\s*\\(").matcher(line);
            if (m.find()) {
                Map<String, Integer> left = new LinkedHashMap<>();
                for (String k : List.of("void ", "int ", "long ", "double ", "boolean ", "String ", "List<String> ")) {
                    parseOnly = false;
                    try { left.put(k, compile(with(List.of(new Edit(e.file, from + m.start(1), from + m.start(1), k)))).size()); } finally { parseOnly = true; }
                }
                int least = Collections.min(left.values());
                String k = left.entrySet().stream().filter(x -> x.getValue() == least).findFirst().get().getKey();
                add(out, "fix", 1, k, new Edit(e.file, from + m.start(1), from + m.start(1), k));
                Matcher c = Pattern.compile("\\b(?:class|record|enum)\\s+(\\w+)").matcher(t);
                while (c.find()) if (!c.group(1).equals(m.group(1)) && near(c.group(1), m.group(1))) add(out, "fix", 1, c.group(1), new Edit(e.file, from + m.start(1), from + m.end(1), c.group(1)));
            }
        }
    }
    /** The same, where the types of the code are needed. */
    static void typed(List<Way> out, Err e, CompilationUnitTree u, TreePath p) {
        String c = e.code, f = e.file, t = texts.get(f);
        if (c.contains("override.incompatible.ret")) {
            Matcher m = Pattern.compile("return type (\\S+) is not compatible with (\\S+)").matcher(e.text);
            TreePath d = up(p, MethodTree.class);
            if (m.find() && d != null) add(out, "returns", 1, m.group(2), retype(trees.getElement(d), simple(m.group(2))));
        }
        if (c.contains("invalid.accessor")) {
            TreePath d = up(p, MethodTree.class), k = up(p, ClassTree.class);
            if (d != null && k != null && trees.getElement(k) instanceof TypeElement o) for (RecordComponentElement r : o.getRecordComponents()) if (r.getSimpleName().contentEquals(((MethodTree) d.getLeaf()).getName())) { Tree q = ((MethodTree) d.getLeaf()).getReturnType(); add(out, "fix", 1, "", new Edit(f, start(u, q), end(u, q), simple(r.asType()))); }
        }
        if (c.contains("override.static")) words(out, up(p, MethodTree.class), "static");
        if (c.contains("const.expr") || c.contains("string.const")) { Element x = trees.getElement(p); if (x != null && trees.getPath(x) != null) words(out, trees.getPath(x), "final"); }
        if (c.contains("not.def.public") || c.contains("report.access") || c.contains("not.def.access")) {
            Element x = trees.getElement(p);
            for (Element y = x; y != null; y = y.getEnclosingElement()) if (trees.getPath(y) != null && (y instanceof TypeElement || y == x)) words(out, trees.getPath(y), "public");
        }
        if (c.contains("no.encl.instance")) { TreePath k = up(p, ClassTree.class); if (k != null && trees.getElement(k) instanceof TypeElement o && o.getSuperclass() instanceof DeclaredType d && trees.getPath(d.asElement()) != null) words(out, trees.getPath(d.asElement()), "static"); }
        if (c.contains("restricted.type.not.allowed.here") || c.contains("cant.infer.local.var")) {
            TreePath v = up(p, VariableTree.class);
            int a = v == null || start(u, v.getLeaf()) < 0 ? -1 : t.indexOf("var ", start(u, v.getLeaf()));
            if (a >= 0 && a <= e.pos + 4 && ((VariableTree) v.getLeaf()).getInitializer() != null) { String n = simple(type(new TreePath(v, ((VariableTree) v.getLeaf()).getInitializer()))); if (named(n)) add(out, "mend", 1, n, new Edit(f, a, a + 3, n)); }
        }
        // What prints or passes on the result of a method that returns none.
        if (c.contains("void.not.allowed") || (c.contains("incompatible") || c.contains("cant.apply") || c.contains("prob.found")) && e.text.contains("void")) {
            for (TreePath q = p; q != null; q = q.getParentPath()) if (q.getLeaf() instanceof MethodInvocationTree o && o.getArguments().size() == 1 && o.getArguments().get(0) instanceof MethodInvocationTree i && trees.getElement(new TreePath(new TreePath(q, i), i.getMethodSelect())) instanceof ExecutableElement x && x.getReturnType().getKind() == TypeKind.VOID) { add(out, "fix", 1, "", new Edit(f, start(u, o), end(u, o), of(f, u, i))); break; }
        }
        // A variable a lambda reads and other code changes: a copy that stays as it is.
        if (c.contains("effectively.final") && p.getLeaf() instanceof IdentifierTree id) {
            TreePath l = up(p, LambdaExpressionTree.class, ClassTree.class), s = l;
            while (s != null && !(s.getParentPath() != null && s.getParentPath().getLeaf() instanceof BlockTree)) s = s.getParentPath();
            Element x = trees.getElement(p);
            if (l != null && s != null && x != null && named(simple(x.asType()))) {
                boolean[] set = { false };
                List<Edit> all = new ArrayList<>();
                String was = id.getName().toString(), now = was + "Now";
                new TreeScanner<Void, Void>() {
                    void is(Tree q) { if (q instanceof IdentifierTree i && i.getName().contentEquals(was)) set[0] = true; }
                    @Override public Void visitAssignment(AssignmentTree q, Void v) { is(q.getVariable()); return super.visitAssignment(q, v); }
                    @Override public Void visitCompoundAssignment(CompoundAssignmentTree q, Void v) { is(q.getVariable()); return super.visitCompoundAssignment(q, v); }
                    @Override public Void visitUnary(UnaryTree q, Void v) { if (q.getKind().name().matches(".*(?:INCREMENT|DECREMENT)")) is(q.getExpression()); return super.visitUnary(q, v); }
                    @Override public Void visitIdentifier(IdentifierTree q, Void v) { if (q.getName().contentEquals(was)) all.add(new Edit(f, start(u, q), end(u, q), now)); return null; }
                }.scan(l.getLeaf(), null);
                int a = start(u, s.getLeaf());
                String indent = t.substring(t.lastIndexOf('\n', a) + 1, a);
                if (!set[0] && indent.isBlank()) { all.add(0, new Edit(f, a, a, simple(x.asType()) + " " + now + " = " + was + ";\n" + indent)); add(out, "copy", 1, was, all.toArray(new Edit[0])); }
            }
        }
        // A field used above the line that declares it.
        if (c.contains("forward.ref")) {
            Element x = trees.getElement(p);
            TreePath d = x == null ? null : trees.getPath(x), k = up(p, VariableTree.class);
            if (d != null && k != null && d.getLeaf() instanceof VariableTree v && v.getInitializer() instanceof LiteralTree) { String s = of(f, u, v); int a = start(u, k.getLeaf()); String indent = t.substring(t.lastIndexOf('\n', a) + 1, a); if (!s.contains("\n") && indent.isBlank()) add(out, "fix", 1, "", new Edit(f, a, a, s + "\n" + indent), new Edit(f, start(u, v), end(u, v), "")); }
        }
    }
    /** A lambda or method reference where a plain value is needed: a library's method of that name that does take one, or what
     *  a lambda without parameters gives, written as the value itself. */
    static void piece(List<Way> out, String f, CompilationUnitTree u, TreePath p, int pos) {
        TreePath l = up(p, LambdaExpressionTree.class, MemberReferenceTree.class);
        if (l == null) return;
        TreePath c = up(l, MethodInvocationTree.class);
        if (c != null && ((MethodInvocationTree) c.getLeaf()).getMethodSelect() instanceof IdentifierTree i) library(out, f, u, new TreePath(c, i), i.getName().toString(), true);
        if (l.getLeaf() instanceof LambdaExpressionTree x && x.getParameters().isEmpty() && x.getBodyKind() == LambdaExpressionTree.BodyKind.EXPRESSION) add(out, "value", 1, "", new Edit(f, start(u, x), end(u, x), of(f, u, x.getBody())));
    }
    static List<Way> ways(Err e) {
        List<Way> out = new ArrayList<>();
        lines(out, e);
        Matcher lone = Pattern.compile("symbol:\\s+(?:class|variable) ([A-Z]\\w*)|package ([A-Z]\\w*) does not exist").matcher(e.text);
        if (!parseOnly && units.get(e.file) != null && lone.find()) bring(out, e.file, units.get(e.file), lone.group(1) == null ? lone.group(2) : lone.group(1));
        if (parseOnly) { syntax(out, e); return out; }
        CompilationUnitTree u = units.get(e.file);
        TreePath p = u == null ? null : node(u, e.pos);
        if (p == null) return out;
        String c = e.code;
        hidden(out, e.file, u);
        TreePath whole = p;
        // The whole expression the message is about, not its first word.
        for (TreePath q = p; q != null && q.getLeaf() instanceof ExpressionTree; q = q.getParentPath()) if (start(u, q.getLeaf()) >= e.from && end(u, q.getLeaf()) <= e.to) whole = q;
        if (c.contains("cant.apply")) call(out, e.file, u, p, e.pos);
        if (c.contains("cant.resolve") || c.contains("not.def.public")) { TreePath q = p; if (!(q.getLeaf() instanceof MemberSelectTree) && !(q.getLeaf() instanceof IdentifierTree)) q = up(p, MemberSelectTree.class, IdentifierTree.class); if (q != null) name(out, e.file, u, q, e.pos); }
        Matcher m = Pattern.compile("(\\S.*) cannot be converted to (\\S.*?)\\s*$", Pattern.MULTILINE).matcher(e.text);
        if (c.contains("prob.found.req") || c.contains("incompatible") || c.contains("type.found.req")) {
            boolean says = m.find();
            if (e.text.contains("is not a functional interface")) piece(out, e.file, u, p, e.pos);
            if (e.text.contains("inference variable") || e.text.matches("(?s).*<.*> cannot be converted to .*<.*>.*")) made(out, e.file, u, p);
            wantFull = says ? m.group(2).trim() : null;
            convert(out, e.file, u, whole, says ? simple(m.group(1).replaceFirst("^.*: ", "")) : null, says ? simple(m.group(2)) : null);
            wantFull = null;
            Tree q = whole.getParentPath() == null ? null : whole.getParentPath().getLeaf();
            if ((q instanceof MethodInvocationTree i && i.getArguments().contains(whole.getLeaf())) || (q instanceof NewClassTree n && n.getArguments().contains(whole.getLeaf()))) call(out, e.file, u, whole.getParentPath(), e.pos);
        }
        if (c.contains("operator.cant.be.applied") || c.contains("incomparable") || c.contains("not.comparable")) {
            TreePath b = up(p, BinaryTree.class, CompoundAssignmentTree.class);
            // A plain number is never null: what holds it has to be an object, or nothing is there to compare.
            if (b != null && b.getLeaf() instanceof BinaryTree t && (t.getLeftOperand().getKind() == Tree.Kind.NULL_LITERAL || t.getRightOperand().getKind() == Tree.Kind.NULL_LITERAL)) {
                TreePath q = new TreePath(b, t.getLeftOperand().getKind() == Tree.Kind.NULL_LITERAL ? t.getRightOperand() : t.getLeftOperand());
                Element x = trees.getElement(q);
                String box = BOX.get(simple(type(q)));
                if (x != null && box != null) add(out, x instanceof VariableElement ? "declare" : "returns", 1, box, retype(x, box));
                return out;
            }
            if (b != null && b.getLeaf() instanceof BinaryTree t) amounts(out, e.file, u, t, b);
            if (b != null && b.getLeaf() instanceof BinaryTree t) { TreePath l = new TreePath(b, t.getLeftOperand()), q = new TreePath(b, t.getRightOperand()); convert(out, e.file, u, l, null, l.getLeaf() instanceof LiteralTree ? simple(type(q)) : null); convert(out, e.file, u, q, null, q.getLeaf() instanceof LiteralTree ? simple(type(l)) : null); }
        }
        if (c.contains("array.req.but.found") && p.getLeaf() instanceof ArrayAccessTree a) for (String g : List.of("get", "charAt")) add(out, "member", 1, g + "()", new Edit(e.file, end(u, a.getExpression()), end(u, a), "." + g + "(" + of(e.file, u, a.getIndex()) + ")"));
        declaration(out, e, u, p);
        typed(out, e, u, p);
        if (c.contains("bad.operand") || c.endsWith("operator.cant.be.applied")) { TreePath b = up(p, UnaryTree.class); if (b != null) convert(out, e.file, u, new TreePath(b, ((UnaryTree) b.getLeaf()).getExpression()), null, "boolean"); out.removeIf(w -> w.edits.stream().anyMatch(d -> d.text.startsWith("!"))); }
        if (c.contains("ret.outside") || c.contains("unexpected.ret")) { TreePath r = up(p, MethodTree.class); if (r != null) { TreePath v = up(p, ReturnTree.class); if (v != null && ((ReturnTree) v.getLeaf()).getExpression() != null) add(out, "returns", 2, "", retype(trees.getElement(r), simple(type(new TreePath(v, ((ReturnTree) v.getLeaf()).getExpression()))))); } }
        return out;
    }
    static String b64(String s) { return Base64.getEncoder().encodeToString(s.getBytes(StandardCharsets.UTF_8)); }

    /** Seconds allowed, class path, root, the files to keep (one per line), then the files. */
    public static void main(String[] a) throws Exception {
        deadline = System.currentTimeMillis() + Long.parseLong(a[0]) * 1000;
        files = JAVAC.getStandardFileManager(d -> { }, Locale.ENGLISH, StandardCharsets.UTF_8);
        options = List.of("-proc:none", "-nowarn", "-Xmaxerrs", "200", "-cp", a[1]);
        keep = new HashSet<>(List.of(a[3].split("\n")));
        fresh = new HashSet<>(List.of(a[4].split("\n")));
        for (int i = 5; i < a.length; i++) texts.put(a[i], Files.readString(Path.of(a[2], a[i])).replace("\r\n", "\n"));
        StringBuilder out = new StringBuilder();
        List<Err> first = load();
        Map<Err, Way> chosen = round(first, out, "");
        // An error with two causes shows a fix only once the first is out of the way: the others are looked at again with
        // the fixes found so far made. Only fixes that move no line, so the numbers stay those of the file as it is.
        List<Edit> made = new ArrayList<>();
        Set<Integer> lines = new TreeSet<>();
        for (Way w : chosen.values()) if (!made.containsAll(w.edits) && w.edits.stream().allMatch(d -> !d.text.contains("\n") && !texts.get(d.file).substring(d.from, d.to).contains("\n") && made.stream().allMatch(m -> !m.file.equals(d.file) || d.from >= m.to || d.to <= m.from))) {
            made.addAll(w.edits);
            for (Edit d : w.edits) lines.add(1 + (int) texts.get(d.file).substring(0, d.from).chars().filter(c -> c == '\n').count());
        }
        if (!parseOnly && !made.isEmpty() && chosen.size() < first.size() && System.currentTimeMillis() < deadline) {
            Map<String, String> now = with(made);
            Map<String, Err> open = new HashMap<>();
            for (Err e : first) if (!chosen.containsKey(e)) open.put(e.file + e.line + e.code, e);
            texts.putAll(now);
            List<Err> next = load();
            says = open;
            round(next.stream().filter(e -> open.containsKey(e.file + e.line + e.code)).toList(), next, out, String.join(",", lines.stream().map(String::valueOf).toList()));
        }
        System.out.print(out);
        System.out.flush();
        System.exit(0);
    }
    static Map<String, Err> says = Map.of();
    static List<Err> load() throws Exception {
        List<Err> base = new ArrayList<>();
        parseOnly = true;
        units.clear();
        base.addAll(compile(texts));
        if (base.isEmpty()) {
            parseOnly = false;
            tree = task(texts, base);
            for (CompilationUnitTree u : tree.parse()) units.put(name(u.getSourceFile()), u);
            tree.analyze();
            trees = Trees.instance(tree);
            at = trees.getSourcePositions();
            statics = null; classes = null;
        }
        return base;
    }
    static Map<Err, Way> round(List<Err> base, StringBuilder out, String after) { return round(base, base, out, after); }
    static void tell(StringBuilder out, Err e, Way w, int n, int of, String after) {
        Err told = says.getOrDefault(e.file + e.line + e.code, e);
        out.append(String.join("\t", b64(told.file), "" + told.line, b64(told.text), w.kind, "" + w.cost, "" + n, "" + of, b64(w.what), b64(after)));
        Map<String, String> now = with(w.edits);
        for (Edit d : w.edits) {
            String t = texts.get(d.file), s = now.get(d.file);
            int line = (int) t.substring(0, d.from).chars().filter(c -> c == '\n').count();
            // Lines the other edits put in above this one.
            int down = w.edits.stream().filter(k -> k != d && k.file.equals(d.file) && k.from < d.from).mapToInt(k -> (int) (k.text.chars().filter(c -> c == '\n').count() - t.substring(k.from, k.to).chars().filter(c -> c == '\n').count())).sum();
            String was = t.split("\n", -1)[line];
            int col = d.from - (t.substring(0, d.from).lastIndexOf('\n') + 1);
            String then = w.edits.size() == 1 && t.substring(d.from, d.to).indexOf('\n') < 0 && d.text.indexOf('\n') < 0 ? s.split("\n", -1)[line + down] : w.edits.stream().filter(k -> k.file.equals(d.file) && !k.text.contains("\n") && k.from >= d.from - col && k.from <= d.from - col + was.length()).count() > 1 ? s.split("\n", -1)[line + down] : d.text.contains("\n") ? d.text : was.substring(0, col) + d.text + was.substring(Math.min(was.length(), col + d.to - d.from));
            out.append("\t").append(b64(d.file)).append("\t").append(line + 1).append("\t").append(b64(was.trim())).append("\t").append(b64(then.trim())).append("\t").append(d.from == d.to && d.text.contains("\n") ? "before" : "line");
        }
        out.append("\n");
    }
    /** The fixes of each error in ask; what is chosen covers every error a fix takes away on its own. */
    static Map<Err, Way> round(List<Err> ask, List<Err> base, StringBuilder out, String after) {
        Map<Err, Way> chosen = new LinkedHashMap<>();
        Map<String, Integer> tested = new HashMap<>();
        Set<String> done = new HashSet<>();
        List<Way> good = new ArrayList<>();
        for (Err e : ask) {
            if (done.size() >= 8 || !done.add(e.key() + e.line)) continue;
            List<Way> all;
            try { all = ways(e); } catch (RuntimeException x) { continue; }
            // What cured an earlier error along with others comes first.
            all = new ArrayList<>(all); all.addAll(0, good);
            all.sort(Comparator.comparingInt(Way::cost));
            Set<List<Edit>> seen = new HashSet<>();
            int best = 99, kept = 0;
            for (Way w : all) {
                if (System.currentTimeMillis() > deadline) return chosen;
                if (w.cost > best + 1 || kept >= 4) break;
                if (w.edits.isEmpty() || !seen.add(w.edits)) continue;
                int n = tested.computeIfAbsent(w.edits + (parseOnly ? "" : e.key()), k -> cleared(e, base, w.edits));
                if (n <= 0) continue;
                best = Math.min(best, w.cost);
                kept++;
                if (n > 1) good.add(w);
                Way prior = chosen.get(e);
                if (prior == null || n > tested.getOrDefault(prior.edits + (parseOnly ? "" : e.key()), 0)) chosen.put(e, w);
                tell(out, e, w, n, base.size(), after);
            }
            // The name is found with its class in front, and something else is wrong beside it: the name is still to be put right.
            if (kept == 0 && !parseOnly) {
                List<Way> known = all.stream().filter(w -> w.kind.equals("library")).toList();
                for (Way w : all) if (w.kind.equals("many")) { tell(out, e, w, 0, base.size(), after); break; }
                int near = known.stream().mapToInt(Way::cost).min().orElse(0);
                known = known.stream().filter(w -> w.cost == near && found(e, w.edits)).toList();
                if (known.size() == 1) tell(out, e, new Way("belongs", near, known.get(0).what, known.get(0).edits), 0, base.size(), after);
            }
        }
        return chosen;
    }
}
`;

export interface TriedFix {
	path: string;
	line: number;
	error: string;
	/** What was changed: see KronyxFix. */
	kind: string;
	cost: number;
	/** Errors it takes away, of how many. */
	clears: number;
	of: number;
	what: string;
	/** Lines that have to be changed first, as their own fixes say. */
	after?: number[];
	edits: Array<{ path: string; line: number; was: string; now: string; before: boolean }>;
}

const classes = helperClasses("fix", { "KronyxFix.java": SOURCE }, ["KronyxFix.class"]);

const SECONDS = 20;

/** The fixes that compile, for each error of the sources as they are now. */
export async function tryFixes(root: string, sources: readonly string[], classpath: string, keep: readonly string[] = [], fresh: readonly string[] = []): Promise<TriedFix[]> {
	const dir = await classes();
	const files = [...new Set(sources)].filter((f) => f.endsWith(".java") && !path.isAbsolute(f) && existsSync(path.join(root, f))).slice(0, 200);
	if (!dir || !files.length) return [];
	try {
		const { stdout } = await promisify(execFile)("java", ["-cp", dir, "KronyxFix", String(SECONDS), classpath || ".", root, [...new Set(keep)].join("\n") || "-", fresh.join("\n") || "-", ...files], { cwd: root, encoding: "utf8", timeout: (SECONDS + 8) * 1000, maxBuffer: 8 * 1024 * 1024 });
		const un = (s: string | undefined) => Buffer.from(s ?? "", "base64").toString("utf8");
		return stdout.split("\n").filter(Boolean).map((row) => {
			const c = row.split("\t");
			const edits: TriedFix["edits"] = [];
			for (let i = 9; i + 4 < c.length; i += 5) edits.push({ path: un(c[i]), line: Number(c[i + 1]), was: un(c[i + 2]), now: un(c[i + 3]), before: c[i + 4] === "before" });
			return { path: un(c[0]), line: Number(c[1]), error: un(c[2]), kind: c[3]!, cost: Number(c[4]), clears: Number(c[5]), of: Number(c[6]), what: un(c[7]), ...(c[8] ? { after: un(c[8]).split(",").map(Number) } : {}), edits: edits.filter((e, i) => edits.findIndex((x) => x.path === e.path && x.line === e.line && x.now === e.now) === i) };
		});
	} catch {
		return [];
	}
}

/** Edits that leave what the program does alone: the harness may make them. */
const SAFE = new Set(["syntax", "literal", "declare", "returns", "new", "mend", "wider", "library", "belongs"]);

/** Taking `final` off a private field: only the class itself can tell, so what the program does stays as it is. */
const unlocked = (f: TriedFix): boolean => {
	const e = f.edits[0];
	return f.kind === "word-out" && f.edits.length === 1 && !!e && !e.before && /^private\s(?!.*\bstatic\b)/.test(e.was.trim()) && e.was.trim().replace(/\bfinal\s+/, "") === e.now.trim() && e.was.trim() !== e.now.trim();
};

const place = (f: TriedFix, e: TriedFix["edits"][number]) => `${e.path === f.path ? "line" : `${e.path.split("/").pop()} line`} ${e.line}`;
const spell = (f: TriedFix): string => f.edits.map((e) => (!e.now ? `delete ${place(f, e)} (\`${e.was}\`)${f.kind === "mend" && f.edits.length === 1 && e.path === f.path ? `: delete that line with replace_lines (start_line ${e.line}, end_line ${e.line}, new_text "")` : ""}` : e.before ? `put \`${e.now.split("\n")[0]}\` above ${place(f, e)}` : `change ${place(f, e)} to \`${e.now}\``)).join(" and ");
const about = (f: TriedFix): string => {
	switch (f.kind) {
		case "extra": return `The call has one argument too many: \`${f.what}\`. What it was to do there is then not done: leave it out only when nothing needs it. `;
		case "gives": return `\`${f.what}\` gives one ready made. ${f.edits.length > 1 ? "In one edit: " : ""}`;
		case "wider": { const [wide, narrow] = f.what.split(/ (?=[^ ]+$)/); return `What comes back is a \`${wide}\`, the more general type: every \`${narrow}\` is one, but not the other way round. Declare it as \`${wide}\`${f.edits.length > 1 ? ` everywhere it goes, in one edit: ` : ". "}`; }
		case "static": return `\`${f.what}\` uses nothing of an object, so it can be static, and its class calls it by name. Make both changes in one edit: `;
		case "object": return `It is a method of an object, called on one: `;
		case "elsewhere": return `Another class has it. `;
		case "library": case "belongs": { const [home, name] = f.what.split(" "); return `\`${name}\` is a static member of \`${home}\`, and its bare name finds nothing here. `; }
		case "hides": { const [home, name] = f.what.split(" "); return `The file's own \`${name}\`, written in this run, does not fit this call; \`${home}.${name}\` does. If that is the one meant, call it and delete the file's own: `; }
		case "bring": return `\`${f.what.split(".").pop()}\` is not imported here. `;
		case "value": return `A \`() -> …\` is a piece of code to run later, and a plain value is needed here: `;
		case "missing": return `The call leaves out an argument: \`${f.what}\`. `;
		case "order": return `Two arguments are the wrong way round: \`${f.what.replace(" and ", "` and `")}\`. `;
		case "field": return `\`${f.what.split(" ").pop()}\` is declared inside another method, so this one cannot see it, and a number passed in would only be a copy. One field both use: `;
		case "move": return `\`${f.what}\` is declared further down in the same method, and a variable can be used only below its declaration. Move the declaration up, in one edit: `;
		case "own": return `The \`${f.what}\` declared elsewhere in this method belongs to another block. This block needs one of its own: `;
		case "instead": return `The program has a method that returns the type needed here, \`${f.what}\`: `;
		case "variable": return `\`${f.what.split(" ")[0]}\` already holds a \`${f.what.split(" ").slice(1).join(" ")}\` here: `;
		case "import": return `The import brings in another \`${f.what}\` than the project's own, which stands in the same package and needs no import: `;
		case "copy": return `The code inside the lambda or inner class may only read a variable that never changes after it is set. A copy made just before it holds the value of that moment: `;
		default: return unlocked(f) ? "The field gets a new value here, so it cannot be `final`; without the word the program does the same. " : "";
	}
};
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What to say about one error's fixes. One way: the edit. Several: each, and that they all compile. */
export function sayFixes(ways: readonly TriedFix[]): string | undefined {
	if (!ways.length) return undefined;
	const said = [...new Map(ways.map((w) => [spell(w), w])).values()];
	const text = sayWays(said);
	const first = ways[0]!.after;
	return first ? `Once line${first.length > 1 ? "s" : ""} ${first.join(" and ")} ${first.length > 1 ? "are" : "is"} changed as said for the other error${first.length > 1 ? "s" : ""}: ${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
}

/** The ways worth naming: the most errors gone, the smallest edits. */
function chosen(ways: readonly TriedFix[]): TriedFix[] {
	const most = Math.max(...ways.map((w) => w.clears));
	const best = ways.filter((w) => w.clears === most);
	const cheap = Math.min(...best.map((w) => w.cost));
	return best.filter((w) => w.cost <= cheap + (cheap > 3 ? 0 : 1)).slice(0, 3);
}

/** The edits of the one fix that is named, when it takes more than one. */
function partsOf(ways: readonly TriedFix[]): { parts?: FixPart[] } {
	const take = chosen([...new Map(ways.map((w) => [spell(w), w])).values()]);
	const edits = take.length === 1 && !take[0]!.after ? take[0]!.edits : [];
	return edits.length > 1 ? { parts: edits.map((e) => ({ path: e.path, line: e.line, was: e.was, now: e.now, ...(e.before ? { before: true as const } : {}) })) } : {};
}

function sayWays(ways: readonly TriedFix[]): string {
	const most = Math.max(...ways.map((w) => w.clears));
	const take = chosen(ways);
	const gone = (n: number) => (n > 1 ? `this error and ${n - 1} other${n > 2 ? "s" : ""} go away` : "this error goes away");
	if (take.length === 1) {
		const f = take[0]!;
		if (f.kind === "bring") return `\`${f.what.split(".").pop()}\` is \`${f.what}\`, which this file does not import: add \`import ${f.what};\` with the other imports. The harness compiled it this way: ${gone(f.clears)}.`;
		if (f.kind === "many") { const [name, ...homes] = f.what.split(" "); return `\`${name}\` is a static member of many library classes (${homes.map((h) => `\`${h}\``).join(", ")}, …), and its bare name finds none of them. Put the class that is meant in front, \`Class.${name}(…)\`, and import it when it is not in \`java.lang\`.`; }
		const e = f.edits[0]!;
		const said = f.edits.every((x) => x.line === e.line && x.now === e.now) && !e.before && e.now && e.path === f.path && (SAFE.has(f.kind) || unlocked(f)) && !f.after ? `Line ${e.line} becomes \`${e.now}\`` : capital(spell(f));
		return `${about(f)}${about(f).endsWith(": ") ? spell(f) : said}. ${f.clears ? `The harness compiled it this way: ${gone(f.clears)}.` : "The name is found that way; what else is wrong beside it shows in the next build."}`;
	}
	return `Each of these takes the error away (${gone(most)}); take the one that does what is asked: ${take.map((f, i) => `${i + 1}) ${about(f).replace(/\. $/, ", ").replace(/^The/, "the").replace(/^Two/, "two")}${spell(f)}`).join("; ")}.`;
}

const firstLine = (s: string) => s.split("\n")[0]!.trim();

/** The hints with the fixes that compiled in place of words that name none, and for errors no rule explains. A rule's own
 *  corrected line stays, unless one edit elsewhere takes away several errors at once. */
export function withTried(hints: readonly BuildHint[], tried: readonly TriedFix[], max: number, sourceAt: (path: string, line: number) => string | undefined): BuildHint[] {
	const groups = new Map<string, TriedFix[]>();
	for (const f of tried) groups.set(`${f.path}:${f.line}:${f.error}`, [...(groups.get(`${f.path}:${f.line}:${f.error}`) ?? []), f]);
	const out = hints.map((h) => ({ ...h }));
	for (const ways of groups.values()) {
		const f = ways[0]!;
		const fix = sayFixes(ways);
		if (!fix) continue;
		const same = out.find((h) => h.path === f.path && (h.line === f.line || h.also?.includes(f.line)) && (firstLine(h.error) === firstLine(f.error) || out.filter((x) => x.path === f.path && x.line === f.line).length === 1));
		const many = Math.max(...ways.map((w) => w.clears)) > 1;
		const spelled = same && /becomes `|[Rr]eplace the line with|add `import|change line \d+ to `|Delete line|delete (?:that )?line/.test(same.fix);
		// Taking a word out or putting one in: why comes from the rule, which javac's message alone does not say.
		const why = same && !spelled && !ways.some(unlocked) && /^word/.test(f.kind) && !/^javac stopped/.test(same.fix) && !same.fix.includes(fix) ? `${same.fix} ` : "";
		if (same && why) { same.fix = `${why}${fix}`; Object.assign(same, partsOf(ways)); delete same.general; continue; }
		if (same) { if (!spelled || (many && ways.some((w) => w.kind === "declare" || w.kind === "returns"))) { same.fix = fix; Object.assign(same, partsOf(ways)); delete same.general; } continue; }
		// The same edit cures another error: it is named there.
		const covered = out.find((h) => h.fix.split(". The harness compiled")[0] === fix.split(". The harness compiled")[0]);
		if (covered) { if (covered.path === f.path && covered.line !== f.line && !covered.also?.includes(f.line)) covered.also = [...(covered.also ?? []), f.line]; continue; }
		const src = sourceAt(f.path, f.line)?.trim();
		if (out.length < max) out.push({ path: f.path, line: f.line, error: firstLine(f.error), fix, ...partsOf(ways), ...(src ? { source: src.length > 160 ? `${src.slice(0, 159)}…` : src } : {}) });
	}
	// One edit for several lines is said once.
	return out.filter((h, i) => {
		const first = out.findIndex((x) => x.path === h.path && x.fix === h.fix);
		if (first === i || !/The harness compiled/.test(h.fix)) return true;
		const x = out[first]!;
		if (h.line !== x.line && !x.also?.includes(h.line)) x.also = [...(x.also ?? []), h.line];
		return false;
	});
}
