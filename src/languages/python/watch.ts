import type { WatchRules } from "../engine/watch";

export const pythonWatch = (): WatchRules => ({
	assigns: /^[ \t]+([A-Za-z_]\w*)(?:\s*:\s*[\w.[\], |]+)?\s*=(?!=)/,
	record: (n, name) => `; kronyx_keep_(${n}, ${name})`,
	// Values, and the files they name that were written to since (`F` and the value's number).
	helper: (out) => `

def kronyx_keep_(n, v, files={}):
    try:
        import base64, os
        with open(${JSON.stringify(out)}, "a", encoding="utf8") as kept:
            stamp = lambda p: (os.stat(p).st_mtime_ns, os.stat(p).st_size)
            for key in list(files):
                if not os.path.isfile(key[1]):
                    del files[key]
                elif stamp(key[1]) != files[key]:
                    files[key] = stamp(key[1])
                    kept.write("F" + str(key[0]) + "\\t\\n")
            if isinstance(v, (str, os.PathLike)) and len(str(v)) < 1000 and os.path.isfile(v) and (n, str(v)) not in files:
                files[(n, str(v))] = stamp(v)
            text = v if isinstance(v, str) else repr(v)
            kept.write(str(n) + "\\t" + base64.b64encode(text[:20000].encode("utf8")).decode() + "\\n")
    except Exception:
        pass
`,
	byLine: true,
});
