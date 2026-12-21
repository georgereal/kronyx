import { describe, expect, it } from "vitest";
import { shellWriteTargets } from "../src/harness/core/canonical";

// Edits made by scripts are writes: the harness must see them the way it sees sed -i.
describe("shellWriteTargets: scripted edits", () => {
	it("python open(path, 'w') with a literal path is a write", () => {
		expect(shellWriteTargets(`python3 -c "p='src/A.java'; s=open(p).read(); open('src/A.java','w').write(s.replace('a','b'))"`)).toEqual(["src/A.java"]);
	});
	it("a python heredoc that writes a literal file is a write", () => {
		expect(shellWriteTargets("python3 - <<'EOF'\nopen('src/main/B.java', 'w').write(open('src/main/B.java').read().replace('x','y'))\nEOF")).toContain("src/main/B.java");
	});
	it("a read-only open() is not a write", () => {
		expect(shellWriteTargets(`python3 -c "print(open('src/A.java').read())"`)).toEqual([]);
		expect(shellWriteTargets(`python3 -c "print(open('src/A.java', 'r').read())"`)).toEqual([]);
	});
	it("perl -pi edits its file", () => {
		expect(shellWriteTargets("perl -pi -e 's/a/b/' src/A.java")).toEqual(["src/A.java"]);
	});
	it("dynamic targets stay unknown (no guessed path)", () => {
		expect(shellWriteTargets(`python3 -c "p=sys.argv[1]; open(p,'w').write('x')"`)).toEqual([]);
	});
});
