/**
 * The ways a call that edits a file can be written wrongly (PLAN-030). Each takes one correct edit and spoils one thing. `says`:
 * what the answer must name when the edit is not made, or with `mustSay` when it is. `mayRefuse`: more than one reading is possible, so asking is right.
 */
export interface EditCase { tool?: string; input: (root: string) => unknown; file?: string; goal?: string; says?: RegExp; mayRefuse?: true; mustSay?: true }

export const FILE = `package com.x;

import java.util.ArrayList;
import java.util.List;

public class Rows {
    private final List<String> rows = new ArrayList<>();

    void add(String line) {
        String text = line.trim();
        if (text.isEmpty()) {
            return;
        }
        rows.add(text);
    }

    int count() {
        return rows.size();
    }

    String show(String name) {
        return "Rows \\"" + name + "\\":\\t" + rows.size() + "\\n";
    }
}
`;
export const OTHER = `package com.x;

public class Main {
    public static void main(String[] args) {
        System.out.println(new Rows().count());
    }
}
`;
const OLD = `        if (text.isEmpty()) {
            return;
        }`;
const NEW = `        if (text.isEmpty() || text.startsWith("#")) {
            return;
        }`;
export const GOAL = FILE.replace(OLD, NEW);
const P = "src/Rows.java";
const edit = (old_text: string, new_text: string, more: object = {}): EditCase["input"] => () => ({ path: P, edits: [{ old_text, new_text }], ...more });
const each = (f: (t: string) => string): EditCase["input"] => edit(f(OLD), f(NEW));
const lines = (f: (l: string, i: number) => string) => (t: string) => t.split("\n").map(f).join("\n");
const rl = (start_line: unknown, end_line: unknown, new_text = NEW, more: object = {}): EditCase => ({ tool: "replace_lines", input: () => ({ path: P, start_line, end_line, new_text, ...more }) });
/** A text put between JSON quotes with only its line ends escaped. */
const asText = (t: string): string => t.replace(/\n/g, "\\n");
const textEdits = (f: (t: string) => string): string => `[{"old_text": "${f(OLD)}", "new_text": "${f(NEW)}"}]`;
const MATCH = /old_text|line \d+|match/i;

export const EDIT_CASES: Record<string, EditCase> = {
	valid: { input: edit(OLD, NEW) },
	// ---- The path ----
	"path-missing": { input: () => ({ edits: [{ old_text: OLD, new_text: NEW }] }) },
	"path-absolute": { input: (root) => ({ path: `${root}/src/Rows.java`, edits: [{ old_text: OLD, new_text: NEW }] }) },
	"path-dot": { input: edit(OLD, NEW, { path: "./src/Rows.java" }) },
	"path-leading-slash": { input: edit(OLD, NEW, { path: "/src/Rows.java" }) },
	"path-backslash": { input: edit(OLD, NEW, { path: "src\\Rows.java" }) },
	"path-name-only": { input: edit(OLD, NEW, { path: "Rows.java" }) },
	"path-wrong-folder": { input: edit(OLD, NEW, { path: "src/main/java/com/x/Rows.java" }) },
	"path-case": { input: edit(OLD, NEW, { path: "src/rows.java" }) },
	"path-quoted": { input: edit(OLD, NEW, { path: "\"src/Rows.java\"" }) },
	"path-backticks": { input: edit(OLD, NEW, { path: "`src/Rows.java`" }) },
	"path-blank-around": { input: edit(OLD, NEW, { path: " src/Rows.java\n" }) },
	"path-with-line": { input: edit(OLD, NEW, { path: "src/Rows.java:11" }) },
	"path-file-url": { input: (root) => ({ path: `file://${root}/src/Rows.java`, edits: [{ old_text: OLD, new_text: NEW }] }) },
	"path-git-prefix": { input: edit(OLD, NEW, { path: "a/src/Rows.java" }) },
	"path-no-such-file": { input: edit("int nothing;", "int something;", { path: "src/None.java" }), says: /src\/None\.java/, mayRefuse: true },
	"path-other-names": { input: () => ({ file_path: P, edits: [{ old_text: OLD, new_text: NEW }] }) },
	"path-filename": { input: () => ({ filename: P, edits: [{ old_text: OLD, new_text: NEW }] }) },
	"path-file": { input: () => ({ file: P, edits: [{ old_text: OLD, new_text: NEW }] }) },
	"path-inside-edit": { input: () => ({ edits: [{ path: P, old_text: OLD, new_text: NEW }] }) },
	// ---- The names and shape of the arguments ----
	"names-old_string": { input: () => ({ path: P, old_string: OLD, new_string: NEW }) },
	"names-old_str": { input: () => ({ path: P, old_str: OLD, new_str: NEW }) },
	"names-camel": { input: () => ({ path: P, edits: [{ oldText: OLD, newText: NEW }] }) },
	"names-search-replace": { input: () => ({ path: P, edits: [{ search: OLD, replace: NEW }] }) },
	"names-old-new": { input: () => ({ path: P, edits: [{ old: OLD, new: NEW }] }) },
	"names-find": { input: () => ({ path: P, edits: [{ find: OLD, replace: NEW }] }) },
	"names-old_string-in-edits": { input: () => ({ path: P, edits: [{ old_string: OLD, new_string: NEW }] }) },
	"names-original-updated": { input: () => ({ path: P, edits: [{ original: OLD, updated: NEW }] }) },
	"shape-top-level": { input: () => ({ path: P, old_text: OLD, new_text: NEW }) },
	"shape-one-object": { input: () => ({ path: P, edits: { old_text: OLD, new_text: NEW } }) },
	"shape-json-text": { input: () => ({ path: P, edits: JSON.stringify([{ old_text: OLD, new_text: NEW }]) }) },
	"shape-list-of-json-texts": { input: () => ({ path: P, edits: [JSON.stringify({ old_text: OLD, new_text: NEW })] }) },
	"shape-wrapped-input": { input: () => ({ input: { path: P, edits: [{ old_text: OLD, new_text: NEW }] } }) },
	"shape-wrapped-arguments": { input: () => ({ name: "edit_file", arguments: { path: P, edits: [{ old_text: OLD, new_text: NEW }] } }) },
	"shape-lines-list": { input: () => ({ path: P, edits: [{ old_text: OLD.split("\n"), new_text: NEW.split("\n") }] }) },
	"shape-pair": { input: () => ({ path: P, edits: [[OLD, NEW]] }) },
	"shape-nulls": { input: edit(OLD, NEW, { script: null, files: null }) },
	"shape-empty-edits": { input: () => ({ path: P, edits: [] }), says: /old_text|edits/, mayRefuse: true },
	"shape-no-new": { input: () => ({ path: P, edits: [{ old_text: OLD }] }), says: /new_text/, mayRefuse: true },
	"shape-no-old": { input: () => ({ path: P, edits: [{ new_text: NEW }] }), says: /old_text/, mayRefuse: true },
	"shape-same-edit-twice": { input: () => ({ path: P, edits: [{ old_text: OLD, new_text: NEW }, { old_text: OLD, new_text: NEW }] }) },
	"shape-empty-edit-beside": { input: () => ({ path: P, edits: [{ old_text: OLD, new_text: NEW }, { old_text: "", new_text: "" }] }) },
	"shape-diff-as-new": { input: () => ({ path: P, edits: [{ old_text: OLD, new_text: `-        if (text.isEmpty()) {\n+        if (text.isEmpty() || text.startsWith("#")) {\n             return;\n         }` }] }), says: MATCH },
	// ---- `edits` as text whose quotes were not escaped: the field names say where each text ends (nemotron adv-focus-r39) ----
	"text-quotes-open": { input: () => ({ path: P, edits: textEdits(asText) }) },
	"text-quotes-open-then-replace_all": { input: () => ({ path: P, edits: `${textEdits(asText).slice(0, -2)}, "replace_all": false}]\n` }) },
	"text-quotes-open-no-brace": { input: () => ({ path: P, edits: textEdits(asText).slice(0, -2) + "]" }) },
	"text-quotes-open-two-edits": { input: () => ({ path: P, edits: `[{"old_text": "    void add(String line) {", "new_text": "    void add(String row) {"}, {"old_text": "line.trim()", "new_text": "row.trim()"}, ${textEdits(asText).slice(1)}` }), goal: GOAL.replace("String line)", "String row)").replace("line.trim()", "row.trim()") },
	"text-quotes-open-new-first": { input: () => ({ path: P, edits: `[{"new_text": "${asText(NEW)}", "old_text": "${asText(OLD)}"}]` }) },
	"text-quotes-open-backslashes": { input: () => ({ path: P, edits: `[{"old_text": "return "Rows \\\\\"" + name + "\\\\\":\\\\t" + rows.size() + "\\\\n";", "new_text": "return "Rows " + name;"}]` }), goal: FILE.replace(/return "Rows [^\n]*/, 'return "Rows " + name;') },
	"text-quotes-open-not-in-file": { input: () => ({ path: P, edits: textEdits((t) => asText(t.replaceAll("text", "other"))) }), says: /old_text line \d+/, mayRefuse: true },
	"text-cut-off": { input: () => ({ path: P, edits: textEdits(asText).slice(0, -30) }), says: /does not end/, mayRefuse: true },
	// A call copied from a shortened one in the history.
	"placeholder-call": { input: () => ({ path: P, elided: "failed edit at seq 372" }), says: /edits is missing/, mayRefuse: true },
	// ---- The JSON ----
	"json-trailing-comma": { input: () => `{"path":"${P}","edits":[{"old_text":${JSON.stringify(OLD)},"new_text":${JSON.stringify(NEW)}},],}` },
	"json-fence": { input: () => `\`\`\`json\n${JSON.stringify({ path: P, edits: [{ old_text: OLD, new_text: NEW }] })}\n\`\`\`` },
	"json-missing-end": { input: () => JSON.stringify({ path: P, edits: [{ old_text: OLD, new_text: NEW }] }).slice(0, -3) },
	"json-more-after": { input: () => `${JSON.stringify({ path: P, edits: [{ old_text: OLD, new_text: NEW }] })}</tool_call>` },
	"json-real-newlines": { input: () => `{"path":"${P}","edits":[{"old_text":"${OLD}","new_text":"${NEW.replace(/"/g, '\\"')}"}]}` },
	"json-cut-in-new": { input: () => JSON.stringify({ path: P, edits: [{ old_text: OLD, new_text: NEW }] }).slice(0, -40), says: MATCH, mayRefuse: true },
	// ---- The text: blanks ----
	"blank-tabs": { input: each((t) => t.replace(/ {4}/g, "\t")) },
	"blank-two-spaces": { input: each((t) => t.replace(/ {4}/g, "  ")) },
	"blank-no-indent": { input: each(lines((l) => l.trim())) },
	"blank-dedented": { input: each(lines((l) => l.slice(8))) },
	"blank-first-line-only": { input: each((t) => t.trimStart()) },
	"blank-trailing": { input: each(lines((l) => `${l}  `)) },
	"blank-crlf": { input: each((t) => t.replace(/\n/g, "\r\n")) },
	"blank-lines-around": { input: each((t) => `\n${t}\n`) },
	// The new text has the blank line too, so the file gets it.
	"blank-line-inside": { input: each((t) => t.replace("{\n", "{\n\n")), goal: GOAL.replace(NEW, NEW.replace("{\n", "{\n\n")) },
	"blank-nbsp": { input: each((t) => t.replace(/ /g, "\u00a0")) },
	"blank-one-line": { input: edit("if (text.isEmpty()) { return; }", 'if (text.isEmpty() || text.startsWith("#")) { return; }'), says: MATCH, mayRefuse: true },
	"blank-file-crlf": { input: edit(OLD, NEW), file: FILE.replace(/\n/g, "\r\n"), goal: GOAL.replace(/\n/g, "\r\n") },
	"blank-file-tabs": { input: edit(OLD, NEW), file: FILE.replace(/ {4}/g, "\t"), goal: GOAL.replace(/ {4}/g, "\t") },
	"blank-file-bom": { input: edit(OLD, NEW), file: `\ufeff${FILE}`, goal: `\ufeff${GOAL}` },
	// ---- The text: marks around or inside it ----
	"mark-fence": { input: each((t) => `\`\`\`java\n${t}\n\`\`\``) },
	"mark-line-numbers": { input: each(lines((l, i) => `${i + 11} | ${l}`)) },
	"mark-line-numbers-tab": { input: each(lines((l, i) => `${i + 11}\t${l}`)) },
	"mark-line-numbers-colon": { input: each(lines((l, i) => `${i + 11}: ${l}`)) },
	"mark-numbers-old-only": { input: edit(lines((l, i) => `${i + 11} | ${l}`)(OLD), NEW) },
	"mark-diff": { input: () => ({ path: P, edits: [{ old_text: lines((l) => `-${l}`)(OLD), new_text: lines((l) => `+${l}`)(NEW) }] }) },
	"mark-quote-angle": { input: each(lines((l) => `> ${l}`)) },
	"mark-conflict": { input: () => ({ path: P, edits: [{ old_text: `<<<<<<< SEARCH\n${OLD}`, new_text: `${NEW}\n>>>>>>> REPLACE` }] }) },
	"mark-cdata": { input: each((t) => `<![CDATA[${t}]]>`) },
	// ---- The text: signs written another way ----
	"sign-escaped-newlines": { input: each((t) => t.replace(/\n/g, "\\n")) },
	"sign-escaped-quotes": { input: edit('        return "Rows \\\\"" + name', '        return "All rows \\\\"" + name'), goal: FILE.replace('return "Rows', 'return "All rows') },
	"sign-unescaped-quotes": { input: edit('return "Rows "" + name + "":\t" + rows.size() + "\n";', 'return "All rows "" + name + "":\t" + rows.size() + "\n";'), goal: FILE.replace('return "Rows', 'return "All rows'), says: MATCH, mayRefuse: true },
	"sign-html": { input: edit("    private final List&lt;String&gt; rows = new ArrayList&lt;&gt;();", "    private final List&lt;String&gt; rows = new ArrayList&lt;&gt;(16);"), goal: FILE.replace("ArrayList<>()", "ArrayList<>(16)") },
	"sign-html-quotes": { input: edit("        return &quot;Rows \\&quot;&quot; + name", "        return &quot;All rows \\&quot;&quot; + name"), goal: FILE.replace('return "Rows', 'return "All rows') },
	"sign-curly-quotes": { input: edit("return “Rows \\”” + name", "return “All rows \\”” + name"), goal: FILE.replace('return "Rows', 'return "All rows') },
	"sign-generics-lost": { input: edit("    private final List rows = new ArrayList<>();", "    private final List<String> rows = new ArrayList<>(16);"), goal: FILE.replace("ArrayList<>()", "ArrayList<>(16)"), says: MATCH, mayRefuse: true },
	// ---- The text: too much, too little ----
	"part-elided": { input: edit("    void add(String line) {\n        // ... existing code ...\n        rows.add(text);\n    }", '    void add(String line) {\n        // ... existing code ...\n        rows.add(text.strip());\n    }'), goal: FILE.replace("rows.add(text)", "rows.add(text.strip())"), says: MATCH, mayRefuse: true },
	"part-elided-new-only": { input: edit("        String text = line.trim();\n        if (text.isEmpty()) {\n            return;\n        }\n        rows.add(text);", "        // ... existing code ...\n        rows.add(text.strip());"), goal: FILE, says: /existing code|elided|left out|\.\.\./i, mayRefuse: true },
	"part-not-unique": { input: edit("rows.size()", "rows.size() + 1"), says: /2 (?:places|times|matches)|matches 2|line/i, mayRefuse: true },
	"part-all-places": { input: () => ({ path: P, edits: [{ old_text: "rows.size()", new_text: "(rows.size())", replace_all: true }] }), goal: FILE.replaceAll("rows.size()", "(rows.size())") },
	"part-all-as-text": { input: () => ({ path: P, edits: [{ old_text: "rows.size()", new_text: "(rows.size())", replace_all: "true" }] }), goal: FILE.replaceAll("rows.size()", "(rows.size())") },
	"part-already-made": { input: edit(OLD, NEW), file: GOAL, goal: GOAL },
	"part-same": { input: edit(OLD, OLD), says: /same|identical|nothing|already/i, mayRefuse: true },
	"part-brace-cut-both": { input: edit(OLD.replace(/\n +\}$/, ""), NEW.replace(/\n +\}$/, "")) },
	"part-brace-cut-new": { input: edit(OLD, NEW.replace(/\n +\}$/, "")), says: /`\}`|brace|bracket/i },
	"part-brace-extra-new": { input: edit(OLD, `${NEW}\n    }`) },
	"part-comment-lost": { input: edit("    int count() {\n        return rows.size();\n    }\n    String show", "    int count() {\n        return rows.size() + 0;\n    }\n    String show"), goal: FILE.replace("return rows.size();", "return rows.size() + 0;") },
	"part-slip-in-context": { input: edit("        String txt = line.trim();\n        if (text.isEmpty()) {", '        String txt = line.trim();\n        if (text.isEmpty() || text.startsWith("#")) {'), says: MATCH, mayRefuse: true },
	"part-comment-in-front": { input: edit("    /** How many rows. */\n    int count() {\n        return rows.size();\n    }", "    int count() {\n        return rows.size() + 0;\n    }"), goal: FILE.replace("return rows.size();", "return rows.size() + 0;") },
	"part-class-line-twice": { input: edit("import java.util.List;\n\npublic class Rows {", "import java.util.List;\nimport java.util.Set;\n\npublic class Rows {\n    int seen;\n\npublic class Rows {"), goal: FILE.replace("import java.util.List;\n\npublic class Rows {", "import java.util.List;\nimport java.util.Set;\n\npublic class Rows {\n    int seen;\n") },
	"part-whole-file": { input: edit(FILE, GOAL) },
	// ---- replace_lines ----
	"range-valid": rl(11, 13),
	"range-texts": rl("11", "13"),
	"range-as-list": { tool: "replace_lines", input: () => ({ path: P, lines: [11, 13], new_text: NEW }) },
	"range-as-words": { tool: "replace_lines", input: () => ({ path: P, lines: "11-13", new_text: NEW }) },
	"range-camel": { tool: "replace_lines", input: () => ({ path: P, startLine: 11, endLine: 13, newText: NEW }) },
	"range-start-end": { tool: "replace_lines", input: () => ({ path: P, start: 11, end: 13, new_text: NEW }) },
	"range-content": { tool: "replace_lines", input: () => ({ path: P, start_line: 11, end_line: 13, content: NEW }) },
	"range-reversed": rl(13, 11),
	"range-one-short": rl(11, 12),
	// Exactly what was asked for: the answer has to name the statement that went with it.
	"range-one-long": { ...rl(11, 14), goal: GOAL.replace("        rows.add(text);\n", ""), mustSay: true, says: /rows\.add|line 14/ },
	"range-one-early": { ...rl(10, 13), goal: GOAL.replace("        String text = line.trim();\n", ""), mustSay: true, says: /String text|line 10/ },
	"range-one-late": rl(12, 13),
	"range-no-end": { ...rl(11, undefined, '        if (text.isEmpty() || text.startsWith("#")) {') },
	"range-in-another-method": { ...rl(11, 13, "    int count() {\n        return rows.size() + 0;\n    }"), goal: FILE.replace("return rows.size();", "return rows.size() + 0;"), mustSay: true, says: /count.*lines 17-19/ },
	"range-past-file": { ...rl(60, 62), says: /\d+ lines|end of|past/i, mayRefuse: true },
	"range-numbered": rl(11, 13, lines((l, i) => `${i + 11} | ${l}`)(NEW)),
	"range-fence": rl(11, 13, `\`\`\`java\n${NEW}\n\`\`\``),
	"range-no-indent": rl(11, 13, lines((l) => l.slice(8))(NEW)),
	"range-text-as-edit": { tool: "replace_lines", input: () => ({ path: P, old_text: OLD, new_text: NEW }) },
	"range-as-edit-file": { input: () => ({ path: P, start_line: "11", end_line: "13", new_text: NEW }) },
	"range-inside-edits": { input: () => ({ path: P, edits: [{ start_line: 11, end_line: 13, new_text: NEW }] }) },
	"range-escaped-newlines": rl(11, 13, NEW.replace(/\n/g, "\\n")),
	// ---- insert_lines and write_file ----
	"insert-valid": { tool: "insert_lines", input: () => ({ path: P, line: 14, content: "        System.out.println(text);" }), goal: FILE.replace("        rows.add(text);", "        System.out.println(text);\n        rows.add(text);") },
	"insert-text-name": { tool: "insert_lines", input: () => ({ path: P, line: 14, text: "        System.out.println(text);" }), goal: FILE.replace("        rows.add(text);", "        System.out.println(text);\n        rows.add(text);") },
	"insert-numbered": { tool: "insert_lines", input: () => ({ path: P, line: 14, content: "14 |         System.out.println(text);" }), goal: FILE.replace("        rows.add(text);", "        System.out.println(text);\n        rows.add(text);") },
	"write-valid": { tool: "write_file", input: () => ({ path: P, content: GOAL }) },
	"write-fence": { tool: "write_file", input: () => ({ path: P, content: `\`\`\`java\n${GOAL}\`\`\`` }) },
	"write-numbered": { tool: "write_file", input: () => ({ path: P, content: lines((l, i) => `${i + 1} | ${l}`)(GOAL.trimEnd()) + "\n" }) },
	"write-text-name": { tool: "write_file", input: () => ({ path: P, text: GOAL }) },
	"write-escaped-newlines": { tool: "write_file", input: () => ({ path: P, content: GOAL.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t") }) },
	"write-lines-list": { tool: "write_file", input: () => ({ path: P, content: GOAL.split("\n") }) },
	"write-elided": { tool: "write_file", input: () => ({ path: P, content: GOAL.replace(/    int count[\s\S]*?\n    \}\n/, "    // ... rest of the code unchanged ...\n") }), goal: FILE, says: /\.\.\.|unchanged|whole/i, mayRefuse: true },
};
