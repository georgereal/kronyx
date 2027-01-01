import type { WatchRules } from "../engine/watch";

/** One class a file, beside the file's own: its name holds a part of the place it writes to, so two files do not clash. */
let made = 0;
export function javaWatch(): WatchRules {
	const cls = `KronyxSeen${++made}`;
	return {
		assigns: /^\s+(?!(?:return|throw|else|case|assert|private|public|protected|static|abstract)\b)(?:final\s+)?(?:(?:[a-z]\w*\.)*[\w$]+(?:<.*>)?(?:\[\])*\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)/,
		record: (n, name) => ` ${cls}.keep(${n}, ${name});`,
		helper: (out) => helper(cls, out),
		depth: 2,
	};
}

/** Writes values down, and the files they name that were written to since (`F` and the value's number). Each name of a file
 *  counts from when it was given: the test itself writes to the one it just created. */
const helper = (cls: string, out: string): string => `class ${cls} {
	static final java.util.Map<String, Object[]> files = new java.util.LinkedHashMap<>();
	static synchronized void keep(int n, Object v) {
		try {
			for (String key : new java.util.ArrayList<>(files.keySet())) {
				Object[] was = files.get(key);
				java.nio.file.Path at = (java.nio.file.Path) was[2];
				if (!java.nio.file.Files.isRegularFile(at)) { files.remove(key); continue; }
				String now = stamp(at);
				if (!now.equals(was[1])) { was[1] = now; line("F" + was[0], ""); }
			}
			java.nio.file.Path p = v instanceof java.io.File ? ((java.io.File) v).toPath() : v instanceof java.nio.file.Path ? (java.nio.file.Path) v : v instanceof String && ((String) v).length() < 1000 ? java.nio.file.Paths.get((String) v) : null;
			if (p != null && java.nio.file.Files.isRegularFile(p) && !files.containsKey(n + " " + p)) files.put(n + " " + p, new Object[]{ n, stamp(p), p });
		} catch (Throwable e) { }
		try {
			String s = java.util.Arrays.deepToString(new Object[]{ v });
			s = s.substring(1, s.length() - 1);
			line("" + n, s.length() > 20000 ? s.substring(0, 20000) : s);
		} catch (Throwable e) { }
	}
	static String stamp(java.nio.file.Path p) throws java.io.IOException { return java.nio.file.Files.getLastModifiedTime(p) + " " + java.nio.file.Files.size(p); }
	static void line(String n, String s) throws java.io.IOException {
		java.nio.file.Files.write(java.nio.file.Paths.get(${JSON.stringify(out)}), (n + "\\t" + java.util.Base64.getEncoder().encodeToString(s.getBytes(java.nio.charset.StandardCharsets.UTF_8)) + "\\n").getBytes(java.nio.charset.StandardCharsets.UTF_8), java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
	}
}`;
