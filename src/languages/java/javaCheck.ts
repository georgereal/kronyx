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
import type { CodeFinding } from "../types";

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
  static final Set<String> FILLS = new HashSet<>(Arrays.asList("add", "addAll", "addFirst", "addLast", "put", "putAll", "putIfAbsent", "offer", "push", "clear", "merge"));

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
    // Locals given what one of the project's own methods returns, with where and which. A library call may be made for
    // what it does (reader.readLine() to skip a header), so it does not count. Lists, maps and arrays only: a lost number
    // or text is mostly a leftover, a lost list is missing output.
    final Map<Element, TreeMap<Long, String>> given = new LinkedHashMap<>();
    final Set<Element> aliased = new HashSet<>();
    final Map<Element, TreeSet<Long>> dropped = new LinkedHashMap<>();
    final Map<Element, String> hidden = new HashMap<>();
    // Locals set after their declaration, and this file's setters and calls: topN read from an option, setTopN never called.
    final Map<Element, TreeSet<Long>> set = new LinkedHashMap<>();
    final Map<Element, Long> setters = new LinkedHashMap<>();
    final Set<Element> called = new HashSet<>();
    // Numbers and texts a method is given and changes: with nothing reading them there, the change is lost.
    final Map<Element, String> params = new LinkedHashMap<>();

    // Patterns compiled from one literal, the matchers made from them, and the loops over a matcher's finds.
    final Map<Element, String[]> patterns = new HashMap<>();
    final Map<Element, Element> matchers = new HashMap<>();
    final Map<Element, String[]> direct = new HashMap<>();
    final Map<Element, Long> finds = new LinkedHashMap<>();
    final Set<Element> reassigned = new HashSet<>(), whole = new HashSet<>(), wholeText = new HashSet<>();

    // Locals with the name of a field of their class, and what is done with the fields: with two variables under one name,
    // one may be filled and the other read (nemotron adv-focus-r42 T5-T67).
    final Map<Element, Element> hides = new LinkedHashMap<>();
    final Map<Element, String> madeIn = new HashMap<>();
    final Map<Element, Long> at = new HashMap<>();
    final Map<Element, TreeSet<Long>> fieldFilled = new HashMap<>();
    final Set<Element> fieldRead = new HashSet<>();

    Scan(JavacTask t, CompilationUnitTree u) {
      task = t; unit = u; trees = Trees.instance(t);
      collection = t.getElements().getTypeElement("java.util.Collection");
      map = t.getElements().getTypeElement("java.util.Map");
    }

    void run() {
      scan(unit, null);
      for (Map.Entry<Element, TreeSet<Long>> e : dropped.entrySet())
        out("result-dropped", e.getValue().first(), e.getKey().getSimpleName().toString(), hidden.get(e.getKey()), e.getValue().stream().map(String::valueOf).collect(Collectors.joining(",")));
      for (Map.Entry<Element, TreeMap<Long, String>> e : given.entrySet()) {
        if (read.contains(e.getKey()) || changed.containsKey(e.getKey())) continue;
        out("result-unread", e.getValue().firstKey(), e.getKey().getSimpleName().toString(), e.getValue().firstEntry().getValue(), e.getValue().keySet().stream().map(String::valueOf).collect(Collectors.joining(",")));
      }
      for (Map.Entry<Element, TreeSet<Long>> e : set.entrySet()) {
        if (read.contains(e.getKey()) || changed.containsKey(e.getKey()) || given.containsKey(e.getKey())) continue;
        String name = e.getKey().getSimpleName().toString();
        String idle = setters.entrySet().stream().filter(m -> m.getKey().getSimpleName().toString().equalsIgnoreCase("set" + name) && !called.contains(m.getKey()))
          .map(m -> m.getKey().getSimpleName() + "(" + simple(((ExecutableElement) m.getKey()).getParameters().get(0).asType()) + ") at line " + m.getValue()).collect(Collectors.joining("|"));
        out("assigned-unread", e.getValue().first(), name, idle, e.getValue().stream().map(String::valueOf).collect(Collectors.joining(",")));
      }
      for (Map.Entry<Element, String> e : params.entrySet()) {
        TreeSet<Long> at = changed.get(e.getKey());
        if (at == null || read.contains(e.getKey())) continue;
        out("param-lost", at.first(), e.getKey().getSimpleName().toString(), e.getValue(), at.stream().map(String::valueOf).collect(Collectors.joining(",")));
      }
      for (Map.Entry<Element, Long> e : finds.entrySet()) {
        Element m = e.getKey(), of = matchers.get(m);
        String[] pat = of != null ? patterns.get(of) : direct.get(m);
        if (pat == null || !whole.contains(m) || reassigned.contains(m) || (of != null && reassigned.contains(of))) continue;
        out("one-match", Long.parseLong(pat[0]), of != null ? of.getSimpleName().toString() : m.getSimpleName().toString(), pat[1], String.valueOf(e.getValue()));
      }
      Set<Element> told = new HashSet<>();
      for (Map.Entry<Element, Element> e : hides.entrySet()) {
        Element own = e.getKey(), field = e.getValue();
        TreeSet<Long> into = fieldFilled.get(field), mine = changed.get(own);
        // A field other files can read may be read there.
        if (!field.getModifiers().contains(Modifier.PRIVATE) && !field.getModifiers().contains(Modifier.STATIC)) continue;
        String where = trees.getTree(field) == null ? "0" : String.valueOf(line(trees.getTree(field)));
        boolean lost = into != null && !fieldRead.contains(field) && read.contains(own), kept = into == null && fieldRead.contains(field) && mine != null && !read.contains(own);
        if (lost || kept) told.add(own);
        if (lost || kept) out("hides-field", at.get(own), own.getSimpleName().toString(), (lost ? "field:" : "local:") + where + ":" + madeIn.get(own), (lost ? into : mine).stream().map(String::valueOf).collect(Collectors.joining(",")));
      }
      for (Map.Entry<Element, Long> e : declared.entrySet()) {
        TreeSet<Long> at = changed.get(e.getKey());
        if (at == null || read.contains(e.getKey()) || aliased.contains(e.getKey()) || told.contains(e.getKey())) continue;
        out(containers.contains(e.getKey()) ? "filled-unread" : "updated-unread", e.getValue(), e.getKey().getSimpleName().toString(), "", at.stream().map(String::valueOf).collect(Collectors.joining(",")));
      }
    }

    /** An if / else-if chain that compares one variable with texts and has no last else: what fits none of them passes
     *  without a word. Reported with the texts, the chain's first line and its last. */
    @Override public Void visitIf(IfTree first, Void p) {
      Tree parent = getCurrentPath().getParentPath().getLeaf();
      if (parent instanceof IfTree && ((IfTree) parent).getElseStatement() == first) return super.visitIf(first, p);
      LinkedHashSet<String> texts = new LinkedHashSet<>();
      Set<String> names = new LinkedHashSet<>();
      IfTree last = first;
      int compared = 0;
      while (true) {
        int before = texts.size();
        new TreeScanner<Void, Void>() {
          @Override public Void visitMethodInvocation(MethodInvocationTree c, Void q) {
            if (c.getMethodSelect() instanceof MemberSelectTree && c.getArguments().size() == 1) {
              MemberSelectTree s = (MemberSelectTree) c.getMethodSelect();
              String m = s.getIdentifier().toString();
              if (m.equals("equals") || m.equals("equalsIgnoreCase") || m.equals("endsWith") || m.equals("contentEquals")) {
                ExpressionTree l = s.getExpression(), r = c.getArguments().get(0);
                ExpressionTree text = l instanceof LiteralTree ? l : r, other = text == l ? r : l;
                Object v = text instanceof LiteralTree ? ((LiteralTree) text).getValue() : null;
                String name = root(other);
                if (v instanceof String && !((String) v).isEmpty() && ((String) v).indexOf('|') < 0 && ((String) v).indexOf('\t') < 0 && name != null) { texts.add((String) v); names.add(name); }
              }
            }
            return super.visitMethodInvocation(c, q);
          }
        }.scan(last.getCondition(), null);
        if (texts.size() > before) compared++;
        if (!(last.getElseStatement() instanceof IfTree)) break;
        last = (IfTree) last.getElseStatement();
      }
      if (last.getElseStatement() == null && compared >= 2 && names.size() == 1)
        out("no-else", line(first), names.iterator().next(), String.join("|", texts), line(first) + "," + unit.getLineMap().getLineNumber(trees.getSourcePositions().getEndPosition(unit, last)));
      return super.visitIf(first, p);
    }

    /** The variable a text is taken from (ext, path.toLowerCase()); null for anything else. */
    static String root(ExpressionTree x) {
      while (true) {
        if (x instanceof ParenthesizedTree) x = ((ParenthesizedTree) x).getExpression();
        else if (x instanceof MethodInvocationTree && ((MethodInvocationTree) x).getMethodSelect() instanceof MemberSelectTree) x = ((MemberSelectTree) ((MethodInvocationTree) x).getMethodSelect()).getExpression();
        else return x instanceof IdentifierTree ? ((IdentifierTree) x).getName().toString() : null;
      }
    }

    long line(Tree t) { return unit.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(unit, t)); }

    void out(String kind, long line, String name, String type, String detail) {
      System.out.println(String.join("\t", "${MARK}", kind, unit.getSourceFile().getName(), String.valueOf(line), name, type, detail));
    }

    boolean isA(TypeMirror t, TypeElement of) {
      return of != null && t.getKind() == TypeKind.DECLARED && task.getTypes().isAssignable(task.getTypes().erasure(t), task.getTypes().erasure(of.asType()));
    }

    void give(Element to, ExpressionTree value, TreePath at, long line) {
      if (!isA(to.asType(), collection) && !isA(to.asType(), map) && to.asType().getKind() != TypeKind.ARRAY) return;
      while (value instanceof ParenthesizedTree) { value = ((ParenthesizedTree) value).getExpression(); at = new TreePath(at, value); }
      if (!(value instanceof MethodInvocationTree)) return;
      Element m = trees.getElement(at);
      if (m == null || m.getKind() != ElementKind.METHOD || trees.getTree(m) == null) return;
      given.computeIfAbsent(to, k -> new TreeMap<>()).put(line, m.getSimpleName().toString());
    }

    /** Line and corrected source of a Pattern.compile("...$") without flags; null for any other expression. */
    String[] endsOnce(ExpressionTree x) {
      if (!(x instanceof MethodInvocationTree)) return null;
      MethodInvocationTree c = (MethodInvocationTree) x;
      String callee = c.getMethodSelect().toString();
      if (!callee.matches("(java\\.util\\.regex\\.)?Pattern\\.compile") || c.getArguments().size() != 1 || !(c.getArguments().get(0) instanceof LiteralTree)) return null;
      String re = String.valueOf(((LiteralTree) c.getArguments().get(0)).getValue());
      if (!re.endsWith("$") || re.startsWith("(?") && !re.startsWith("(?:") || re.contains("(?m") || re.contains("(?s")) return null;
      int slashes = 0;
      for (int i = re.length() - 2; i >= 0 && re.charAt(i) == '\\'; i--) slashes++;
      if (slashes % 2 == 1) return null;
      int depth = 0;
      for (int i = 0; i < re.length(); i++) {
        char ch = re.charAt(i);
        if (ch == '\\') i++; else if (ch == '(') depth++; else if (ch == ')') depth--; else if (ch == '|' && depth == 0) return null;
      }
      String literal;
      try {
        CharSequence all = unit.getSourceFile().getCharContent(true);
        literal = all.subSequence((int) trees.getSourcePositions().getStartPosition(unit, c.getArguments().get(0)), (int) trees.getSourcePositions().getEndPosition(unit, c.getArguments().get(0))).toString();
      } catch (java.io.IOException ex) { return null; }
      if (literal.contains("\n") || literal.contains("\t")) return null;
      String cls = callee.substring(0, callee.length() - ".compile".length());
      return new String[] { String.valueOf(line(x)), cls + ".compile(" + literal + ", " + cls + ".MULTILINE)" };
    }

    /** A text read or captured as a whole, not one line of it. */
    boolean isWhole(ExpressionTree x, TreePath at) {
      if (x instanceof IdentifierTree) return wholeText.contains(trees.getElement(at));
      if (!(x instanceof MethodInvocationTree) || !(((MethodInvocationTree) x).getMethodSelect() instanceof MemberSelectTree)) return false;
      MethodInvocationTree c = (MethodInvocationTree) x;
      MemberSelectTree s = (MemberSelectTree) c.getMethodSelect();
      String called = s.getIdentifier().toString();
      if (called.equals("readString")) return s.getExpression().toString().endsWith("Files");
      TreePath in = new TreePath(new TreePath(at, s), s.getExpression());
      if (called.matches("trim|strip")) return isWhole(s.getExpression(), in);
      TypeMirror t = trees.getTypeMirror(in);
      return called.equals("toString") && t != null && t.toString().matches("java\\.io\\.(ByteArrayOutputStream|StringWriter)");
    }

    void patternsOf(Element e, VariableTree v) {
      ExpressionTree x = v.getInitializer();
      if (e == null || x == null) return;
      TreePath at = new TreePath(getCurrentPath(), x);
      if (isWhole(x, at)) wholeText.add(e);
      String[] once = endsOnce(x);
      if (once != null) patterns.put(e, once);
      if (!(x instanceof MethodInvocationTree) || !(((MethodInvocationTree) x).getMethodSelect() instanceof MemberSelectTree)) return;
      MethodInvocationTree c = (MethodInvocationTree) x;
      MemberSelectTree s = (MemberSelectTree) c.getMethodSelect();
      if (!s.getIdentifier().contentEquals("matcher") || c.getArguments().size() != 1) return;
      if (isWhole(c.getArguments().get(0), new TreePath(at, c.getArguments().get(0)))) whole.add(e);
      if (s.getExpression() instanceof IdentifierTree) matchers.put(e, trees.getElement(new TreePath(new TreePath(at, s), s.getExpression())));
      else if (endsOnce(s.getExpression()) != null) direct.put(e, endsOnce(s.getExpression()));
    }

    /** A project method makes a list, fills it and returns it, and the call stands alone: what it returned is gone. With
     *  a field of the list's name, the rows were most likely meant for that. */
    @Override public Void visitExpressionStatement(ExpressionStatementTree x, Void p) {
      TreePath at = new TreePath(getCurrentPath(), x.getExpression());
      Element m = x.getExpression() instanceof MethodInvocationTree ? trees.getElement(at) : null;
      Tree of = m != null && m.getKind() == ElementKind.METHOD ? trees.getTree(m) : null;
      if (of instanceof MethodTree && ((MethodTree) of).getBody() != null) {
        TypeMirror back = ((ExecutableElement) m).getReturnType();
        if (isA(back, collection) || isA(back, map)) {
          final Map<String, Long> made = new LinkedHashMap<>();
          final Set<String> filled = new HashSet<>(), returned = new HashSet<>();
          final CompilationUnitTree home = trees.getPath(m).getCompilationUnit();
          new TreeScanner<Void, Void>() {
            int inner = 0;
            @Override public Void visitLambdaExpression(LambdaExpressionTree l, Void q) { inner++; super.visitLambdaExpression(l, q); inner--; return null; }
            @Override public Void visitMemberReference(MemberReferenceTree r, Void q) {
              if (r.getName().toString().matches("add|addAll|put|putAll")) filled.add(r.getQualifierExpression().toString());
              return super.visitMemberReference(r, q);
            }
            @Override public Void visitClass(ClassTree c, Void q) { return null; }
            @Override public Void visitVariable(VariableTree v, Void q) {
              if (inner == 0 && v.getInitializer() instanceof NewClassTree && ((NewClassTree) v.getInitializer()).getArguments().isEmpty()) made.put(v.getName().toString(), home.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(home, v)));
              return super.visitVariable(v, q);
            }
            @Override public Void visitMethodInvocation(MethodInvocationTree c, Void q) {
              if (c.getMethodSelect() instanceof MemberSelectTree && ((MemberSelectTree) c.getMethodSelect()).getIdentifier().toString().matches("add|addAll|put|putAll")) filled.add(((MemberSelectTree) c.getMethodSelect()).getExpression().toString());
              return super.visitMethodInvocation(c, q);
            }
            @Override public Void visitReturn(ReturnTree r, Void q) { if (inner == 0) returned.add(String.valueOf(r.getExpression())); return super.visitReturn(r, q); }
          }.scan(((MethodTree) of).getBody(), null);
          for (Map.Entry<String, Long> e : made.entrySet()) if (filled.contains(e.getKey()) && returned.contains(e.getKey())) {
            boolean hides = ElementFilter.fieldsIn(m.getEnclosingElement().getEnclosedElements()).stream().anyMatch(f -> f.getSimpleName().contentEquals(e.getKey()));
            dropped.computeIfAbsent(m, k -> new TreeSet<>()).add(line(x));
            hidden.put(m, hides && home == unit ? e.getKey() + ":" + e.getValue() : "");
          }
        }
      }
      return super.visitExpressionStatement(x, p);
    }

    @Override public Void visitWhileLoop(WhileLoopTree w, Void p) {
      ExpressionTree x = w.getCondition();
      TreePath at = new TreePath(getCurrentPath(), x);
      while (x instanceof ParenthesizedTree) { x = ((ParenthesizedTree) x).getExpression(); at = new TreePath(at, x); }
      if (x instanceof MethodInvocationTree && ((MethodInvocationTree) x).getArguments().isEmpty() && ((MethodInvocationTree) x).getMethodSelect() instanceof MemberSelectTree) {
        MemberSelectTree s = (MemberSelectTree) ((MethodInvocationTree) x).getMethodSelect();
        if (s.getIdentifier().contentEquals("find") && s.getExpression() instanceof IdentifierTree) {
          Element m = trees.getElement(new TreePath(new TreePath(at, s), s.getExpression()));
          if (m != null) finds.putIfAbsent(m, line(w));
        }
      }
      return super.visitWhileLoop(w, p);
    }

    @Override public Void visitVariable(VariableTree v, Void p) {
      Element e = trees.getElement(getCurrentPath());
      // A constant with no body of its own, in an enum whose methods each constant has to write.
      if (e != null && e.getKind() == ElementKind.ENUM_CONSTANT && v.getInitializer() instanceof NewClassTree && ((NewClassTree) v.getInitializer()).getClassBody() == null) {
        String owed = owed((TypeElement) e.getEnclosingElement());
        if (!owed.isEmpty()) out("no-impl", line(v), v.getName().toString(), "constant", owed);
      }
      patternsOf(e, v);
      if (e != null && e.getKind() == ElementKind.LOCAL_VARIABLE) hidesField(e, v);
      if (e != null && e.getKind() == ElementKind.LOCAL_VARIABLE) {
        if (v.getInitializer() != null) give(e, v.getInitializer(), new TreePath(getCurrentPath(), v.getInitializer()), line(v));
        if (isA(e.asType(), collection) || isA(e.asType(), map)) {
          // Only a container this method made: one it was handed may be read by whoever owns it.
          if (v.getInitializer() instanceof NewClassTree) { containers.add(e); declared.put(e, line(v)); }
        } else declared.put(e, line(v));
      }
      return super.visitVariable(v, p);
    }

    void hidesField(Element e, VariableTree v) {
      MethodTree in = null;
      TreePath up = getCurrentPath();
      while (up != null && !(up.getLeaf() instanceof ClassTree)) { if (in == null && up.getLeaf() instanceof MethodTree) in = (MethodTree) up.getLeaf(); up = up.getParentPath(); }
      Element owner = up == null ? null : trees.getElement(up);
      if (in == null || owner == null) return;
      for (Element f : ElementFilter.fieldsIn(owner.getEnclosedElements())) if (f.getSimpleName().equals(e.getSimpleName()) && task.getTypes().isSameType(f.asType(), e.asType())) {
        // An object's field is out of a static method's reach.
        boolean reach = f.getModifiers().contains(Modifier.STATIC) || !in.getModifiers().getFlags().contains(Modifier.STATIC);
        // A field that is made where it is declared, that can never be set again, or a number, needs no second start.
        Tree made = trees.getTree(f);
        boolean begun = f.asType().getKind().isPrimitive() || f.getModifiers().contains(Modifier.FINAL) || made instanceof VariableTree && ((VariableTree) made).getInitializer() != null;
        hides.put(e, f); madeIn.put(e, in.getName() + (!reach ? ":apart" : begun ? ":begun" : "")); at.put(e, line(v));
      }
    }

    /** x.add(v); and x.computeIfAbsent(k, f).add(v); put something in, and what the call gives back is not used. */
    static boolean fills(TreePath select) {
      if (!(select.getLeaf() instanceof MemberSelectTree)) return false;
      String name = ((MemberSelectTree) select.getLeaf()).getIdentifier().toString();
      TreePath call = select.getParentPath(), after = call == null ? null : call.getParentPath();
      if (after == null || !(call.getLeaf() instanceof MethodInvocationTree) || ((MethodInvocationTree) call.getLeaf()).getMethodSelect() != select.getLeaf()) return false;
      if (after.getLeaf() instanceof ExpressionStatementTree) return FILLS.contains(name);
      return name.equals("computeIfAbsent") && fills(after);
    }

    /** What an expression does with a field: fills or sets it, or reads it. A constructor only gives it its first value. */
    void useOfField(Element e, Tree node, TreePath up) {
      Tree parent = up.getLeaf();
      TreePath over = up.getParentPath();
      Tree above = over == null ? null : over.getLeaf();
      Tree.Kind k = parent.getKind();
      boolean alone = above instanceof ExpressionStatementTree;
      boolean change = alone && (parent instanceof AssignmentTree && ((AssignmentTree) parent).getVariable() == node || parent instanceof CompoundAssignmentTree && ((CompoundAssignmentTree) parent).getVariable() == node
          || k == Tree.Kind.POSTFIX_INCREMENT || k == Tree.Kind.PREFIX_INCREMENT || k == Tree.Kind.POSTFIX_DECREMENT || k == Tree.Kind.PREFIX_DECREMENT)
        || fills(up);
      if (!change) { fieldRead.add(e); return; }
      for (TreePath x = up; x != null && !(x.getLeaf() instanceof ClassTree); x = x.getParentPath()) if (x.getLeaf() instanceof MethodTree && ((MethodTree) x.getLeaf()).getName().contentEquals("<init>")) return;
      fieldFilled.computeIfAbsent(e, x -> new TreeSet<>()).add(line(node));
    }

    /** The methods a class still owes: declared above it, implemented nowhere. */
    String owed(TypeElement t) {
      List<ExecutableElement> all = ElementFilter.methodsIn(task.getElements().getAllMembers(t));
      // What every object has (Comparator declares equals again) is never owed.
      List<ExecutableElement> given = ElementFilter.methodsIn(task.getElements().getTypeElement("java.lang.Object").getEnclosedElements());
      return all.stream().filter(x -> x.getModifiers().contains(Modifier.ABSTRACT))
        .filter(x -> all.stream().noneMatch(y -> y != x && !y.getModifiers().contains(Modifier.ABSTRACT) && task.getElements().overrides(y, x, t)))
        .filter(x -> given.stream().noneMatch(y -> y.getModifiers().contains(Modifier.PUBLIC) && y.getSimpleName().equals(x.getSimpleName()) && task.getTypes().isSubsignature((ExecutableType) x.asType(), (ExecutableType) y.asType())))
        .map(x -> signature(x, t)).distinct().limit(7).collect(Collectors.joining("|"));
    }

    String signature(ExecutableElement x, TypeElement in) {
      ExecutableType as = (ExecutableType) x.asType();
      try { as = (ExecutableType) task.getTypes().asMemberOf((DeclaredType) in.asType(), x); } catch (IllegalArgumentException ex) { }
      StringBuilder s = new StringBuilder(x.getModifiers().contains(Modifier.PUBLIC) ? "public " : x.getModifiers().contains(Modifier.PROTECTED) ? "protected " : "");
      s.append(simple(as.getReturnType())).append(" ").append(x.getSimpleName()).append("(");
      for (int i = 0; i < x.getParameters().size(); i++) s.append(i > 0 ? ", " : "").append(simple(as.getParameterTypes().get(i))).append(" ").append(x.getParameters().get(i).getSimpleName());
      return s.append(")").toString();
    }

    @Override public Void visitClass(ClassTree c, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e instanceof TypeElement && (e.getKind() == ElementKind.CLASS || e.getKind().name().equals("RECORD")) && !e.getModifiers().contains(Modifier.ABSTRACT)) {
        String owed = owed((TypeElement) e);
        Tree up = getCurrentPath().getParentPath().getLeaf(), over = getCurrentPath().getParentPath().getParentPath() == null ? null : getCurrentPath().getParentPath().getParentPath().getLeaf();
        // A constant's or an anonymous class's body has no name of its own.
        String name = c.getSimpleName().length() > 0 ? c.getSimpleName().toString() : over instanceof VariableTree ? ((VariableTree) over).getName().toString() : up instanceof NewClassTree ? "new " + ((NewClassTree) up).getIdentifier() : "class";
        if (!owed.isEmpty()) out("no-impl", line(c), name, c.getSimpleName().length() > 0 ? "class" : "body", owed);
      }
      return super.visitClass(c, p);
    }

    /** What a method marked @Override could have meant, when nothing above its class declares it. */
    void overridesNothing(ExecutableElement m, MethodTree tree) {
      if (tree.getModifiers().getAnnotations().stream().noneMatch(a -> a.getAnnotationType().toString().matches("(java\\.lang\\.)?Override"))) return;
      TypeElement owner = (TypeElement) m.getEnclosingElement();
      // A record's own accessor may carry the mark.
      if (owner.getKind().name().equals("RECORD") && m.getParameters().isEmpty() && owner.getEnclosedElements().stream().anyMatch(x -> x.getKind().name().equals("RECORD_COMPONENT") && x.getSimpleName().equals(m.getSimpleName()))) return;
      Set<TypeElement> above = new LinkedHashSet<>();
      Deque<TypeMirror> todo = new ArrayDeque<>(task.getTypes().directSupertypes(owner.asType()));
      while (!todo.isEmpty()) {
        TypeMirror t = todo.poll();
        // A supertype that does not resolve: what it declares is not known.
        if (t.getKind() != TypeKind.DECLARED) return;
        if (above.add((TypeElement) ((DeclaredType) t).asElement())) todo.addAll(task.getTypes().directSupertypes(t));
      }
      List<ExecutableElement> theirs = above.stream().flatMap(t -> ElementFilter.methodsIn(t.getEnclosedElements()).stream()).collect(Collectors.toList());
      if (theirs.stream().anyMatch(x -> task.getElements().overrides(m, x, owner))) return;
      String want = m.getSimpleName().toString();
      String members = theirs.stream().filter(x -> !((TypeElement) x.getEnclosingElement()).getQualifiedName().contentEquals("java.lang.Object") || x.getSimpleName().contentEquals(want))
        .filter(x -> !x.getModifiers().contains(Modifier.STATIC) && !x.getModifiers().contains(Modifier.PRIVATE) && !x.getModifiers().contains(Modifier.FINAL))
        .sorted(Comparator.comparingInt((ExecutableElement x) -> x.getSimpleName().contentEquals(want) ? 0 : 1 + distance(want.toLowerCase(), x.getSimpleName().toString().toLowerCase())))
        .map(x -> signature(x, owner)).distinct().limit(6).collect(Collectors.joining("|"));
      String names = above.stream().filter(t -> !t.getQualifiedName().contentEquals("java.lang.Object")).map(t -> t.getSimpleName().toString()).limit(3).collect(Collectors.joining(", "));
      Tree mark = tree.getModifiers().getAnnotations().stream().filter(a -> a.getAnnotationType().toString().endsWith("Override")).findFirst().get();
      out("no-override", line(mark), signature(m, owner), names, members);
    }

    @Override public Void visitMethod(MethodTree m, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e instanceof ExecutableElement && e.getEnclosingElement() instanceof TypeElement) overridesNothing((ExecutableElement) e, m);
      if (m.getBody() != null) for (VariableTree v : m.getParameters()) {
        Element q = trees.getElement(new TreePath(getCurrentPath(), v));
        if (q != null && (q.asType().getKind().isPrimitive() || q.asType().toString().matches("java\\.lang\\.(?:String|Integer|Long|Double|Float|Short|Byte|Boolean|Character)"))) params.put(q, m.getName().toString());
      }
      if (e != null && m.getParameters().size() == 1 && m.getName().toString().startsWith("set")) setters.put(e, unit.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(unit, m)));
      return super.visitMethod(m, p);
    }

    @Override public Void visitMethodInvocation(MethodInvocationTree c, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e != null) called.add(e);
      return super.visitMethodInvocation(c, p);
    }

    @Override public Void visitMemberReference(MemberReferenceTree r, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e != null) called.add(e);
      return super.visitMemberReference(r, p);
    }

    @Override public Void visitIdentifier(IdentifierTree id, Void p) {
      Element e = trees.getElement(getCurrentPath());
      if (e == null) return null;
      TreePath up = getCurrentPath().getParentPath();
      if (e.getKind() == ElementKind.FIELD) useOfField(e, id, up);
      Tree parent = up.getLeaf();
      if (parent instanceof AssignmentTree && ((AssignmentTree) parent).getVariable() == id) reassigned.add(e);
      Tree statement = up.getParentPath() == null ? null : up.getParentPath().getLeaf();
      boolean assigned = parent instanceof AssignmentTree && ((AssignmentTree) parent).getVariable() == id && statement instanceof ExpressionStatementTree;
      if (assigned) {
        ExpressionTree value = ((AssignmentTree) parent).getExpression();
        if (e.getKind() == ElementKind.LOCAL_VARIABLE) {
          give(e, value, new TreePath(up, value), line(id));
          set.computeIfAbsent(e, k -> new TreeSet<>()).add(line(id));
        }
        // It may now be a container someone else reads.
        if (containers.contains(e) && !(value instanceof NewClassTree)) aliased.add(e);
        return null;
      }
      if (containers.contains(e)) {
        boolean fill = fills(up);
        if (fill) changed.computeIfAbsent(e, k -> new TreeSet<>()).add(line(id)); else read.add(e);
        return null;
      }
      Tree.Kind k = parent.getKind();
      boolean step = k == Tree.Kind.POSTFIX_INCREMENT || k == Tree.Kind.PREFIX_INCREMENT || k == Tree.Kind.POSTFIX_DECREMENT || k == Tree.Kind.PREFIX_DECREMENT;
      boolean compound = parent instanceof CompoundAssignmentTree && ((CompoundAssignmentTree) parent).getVariable() == id;
      if (((step || compound) && statement instanceof ExpressionStatementTree) || ownUpdate(e, up)) changed.computeIfAbsent(e, x -> new TreeSet<>()).add(line(id));
      else read.add(e);
      return null;
    }

    /** The right side of n = n + 1, on its own line: a change of n, not a use of it. */
    boolean ownUpdate(Element e, TreePath up) {
      while (up != null && (up.getLeaf() instanceof BinaryTree || up.getLeaf() instanceof ParenthesizedTree)) up = up.getParentPath();
      if (up == null || !(up.getLeaf() instanceof AssignmentTree) || !(up.getParentPath().getLeaf() instanceof ExpressionStatementTree)) return false;
      ExpressionTree to = ((AssignmentTree) up.getLeaf()).getVariable();
      return to instanceof IdentifierTree && e.equals(trees.getElement(new TreePath(up, to)));
    }

    @Override public Void visitMemberSelect(MemberSelectTree m, Void p) {
      Element own = trees.getElement(getCurrentPath());
      if (own != null && own.getKind() == ElementKind.FIELD) useOfField(own, m, getCurrentPath().getParentPath());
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
export function parseJavaCheck(output: string, root: string): CodeFinding[] | undefined {
	const rows = output.split(/\r?\n/).filter((l) => l.startsWith(`${MARK}\t`)).map((l) => l.split("\t"));
	if (!rows.some((r) => r[1] === "done")) return undefined;
	return rows.flatMap((r): CodeFinding[] => {
		const [, kind, file, line, name, type, detail] = r;
		if (kind !== "filled-unread" && kind !== "updated-unread" && kind !== "result-unread" && kind !== "assigned-unread" && kind !== "param-lost" && kind !== "one-match" && kind !== "no-else" && kind !== "no-method" && kind !== "no-impl" && kind !== "no-override" && kind !== "result-dropped" && kind !== "hides-field") return [];
		const at = Number(line);
		if (!file || !name || !Number.isInteger(at) || at < 1) return [];
		const rel = (path.isAbsolute(file) ? path.relative(root, file) : file).replace(/\\/g, "/");
		return [{
			path: rel,
			line: at,
			kind,
			name,
			...(kind === "no-method" || kind === "no-impl" || kind === "no-override" ? { type: type ?? "", members: (detail ?? "").split("|").filter(Boolean) } : { ...(kind === "result-unread" || kind === "result-dropped" || kind === "hides-field" || kind === "param-lost" || kind === "one-match" ? { type: type ?? "" } : {}), ...((kind === "assigned-unread" || kind === "no-else") && type ? { members: type.split("|") } : {}), lines: (detail ?? "").split(",").map(Number).filter((n) => n > 0) }),
		}];
	});
}

/** Runs the checker over workspace-relative Java files. `classpath` is the project's dependencies (its own classes are
 *  read from source, so this works on a build that failed). */
export async function runJavaCheck(root: string, files: readonly string[], classpath = ""): Promise<CodeFinding[] | undefined> {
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
