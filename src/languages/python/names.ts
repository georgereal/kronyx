/** What a Python module really holds, and where it is (vscode-free). The files are parsed, never imported: importing would
 *  run them. */
import { MANIFESTS, pythonPackages } from "./packages";
import { sharingWords } from "../engine/near";
import { readOnly, type LookUp } from "../engine/looks";

const SCRIPT = `import ast,sys,os,glob,json,difflib,re
name,want=sys.argv[1],sys.argv[2]
cwd=os.getcwd()
venv=[p for d in (".venv","venv") for p in glob.glob(os.path.join(cwd,d,"lib","python*","site-packages"))]
std=[p for p in sys.path if p and "site-packages" not in p]
site=[p for p in sys.path if "site-packages" in p]
def at(d,n):
    for f in (os.path.join(d,n,"__init__.py"),os.path.join(d,n+".py")):
        if os.path.isfile(f): return f
    if os.path.isdir(os.path.join(d,n)): return os.path.join(d,n)
def show(f): return os.path.relpath(f,cwd) if f.startswith(cwd+os.sep) else f
def names(f):
    if not f.endswith(".py"): return [],True
    t=ast.parse(open(f,encoding="utf-8").read())
    out,unsure=[],False
    todo=list(t.body)
    while todo:
        s=todo.pop(0)
        if isinstance(s,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):
            out.append(s.name)
            if s.name=="__getattr__": unsure=True
        elif isinstance(s,(ast.Import,ast.ImportFrom)):
            for a in s.names:
                if a.name=="*": unsure=True
                else: out.append((a.asname or a.name).split(".")[0])
        elif isinstance(s,(ast.If,ast.Try,ast.With,ast.For,ast.While)):
            for k in ("body","orelse","finalbody"): todo+=getattr(s,k,[])
            for h in getattr(s,"handlers",[]): todo+=h.body
        else:
            out+=[n.id for n in ast.walk(s) if isinstance(n,ast.Name) and isinstance(n.ctx,ast.Store)]
    return list(dict.fromkeys(n for n in out if not n.startswith("__"))),unsure
def shapes(f):
    t=ast.parse(open(f,encoding="utf-8").read());o={}
    sig=lambda s:s.name+"("+re.sub(r"^(self|cls)(, )?","",ast.unparse(s.args))+")"
    for s in t.body:
        if isinstance(s,(ast.FunctionDef,ast.AsyncFunctionDef)): o[s.name]="def "+sig(s)
        elif isinstance(s,ast.ClassDef): o[s.name]="class "+s.name+": "+", ".join(sig(m) for m in s.body if isinstance(m,(ast.FunctionDef,ast.AsyncFunctionDef)) and (m.name=="__init__" or not m.name.startswith("_")))[:400]
    return o
def beside(d): return sorted({e[:-3] if e.endswith(".py") else e for e in os.listdir(d) if (e.endswith(".py") and e!="__init__.py") or os.path.isfile(os.path.join(d,e,"__init__.py"))})
parts=name.split(".")
dirs=[cwd,os.path.join(cwd,"src")]+std+venv+site
f=None;where=None
for d in dirs:
    f=at(d,parts[0])
    if f: where=d;break
r={}
if f and where in dirs[:2] and parts[0] in sys.stdlib_module_names: r["hides"]=show(f)
if f:
    seen=[parts[0]]
    for p in parts[1:]:
        d=os.path.dirname(f) if f.endswith("__init__.py") else f
        if not os.path.isdir(d):
            r["single"]=[show(f),".".join(seen)];f=None;break
        n=at(d,p)
        if not n:
            b=beside(d);r["gone"]=[".".join(seen),p,show(d),b[:30],difflib.get_close_matches(p,b,1,0.7)];f=None;break
        f=n;seen.append(p)
elif not want:
    found=[show(x) for d,ds,fs in os.walk(cwd) if not ds.__setitem__(slice(None),[x for x in ds if not x.startswith(".") and x not in ("node_modules","venv","build","dist","__pycache__")]) for x in [at(d,parts[0])] if x]
    b=[x for d in dirs[:2] if os.path.isdir(d) for x in beside(d)]
    r["none"]=[found[:3],difflib.get_close_matches(parts[0],b,1,0.75)]
if f:
    r["file"]=show(f);r["own"]=where in dirs[:2];r["venv"]=where in venv
    if want:
        n,u=names(f);r["has"]=want in n;n=[x for x in n if not x.startswith("_")];r["names"]=n;r["shapes"]=shapes(f) if f.endswith(".py") and not r["has"] else {};r["unsure"]=u;r["near"]=difflib.get_close_matches(want,n,1,0.7)
        if f.endswith("__init__.py") and at(os.path.dirname(f),want): r["sub"]=show(at(os.path.dirname(f),want))
print(json.dumps(r))`;

interface Said {
	hides?: string; single?: [string, string]; gone?: [string, string, string, string[], string[]]; none?: [string[], string[]];
	file?: string; own?: boolean; venv?: boolean; names?: string[]; shapes?: Record<string, string>; unsure?: boolean; has?: boolean; near?: string[]; sub?: string;
}
const code = (t: string) => `\`${t}\``;
const list = (n: readonly string[], more = 0) => `${n.map(code).join(", ")}${more ? ` and ${more} more` : ""}`;

async function ask(root: string, module: string, name: string): Promise<Said | undefined> {
	if (!/^[A-Za-z_][\w.]*$/.test(module) || !/^\w*$/.test(name)) return undefined;
	// -I: nothing of the project's is loaded, not even a file of its that is called like a module used here.
	const out = await readOnly("python3", ["-I", "-B", "-c", SCRIPT, module, name], root);
	try { return JSON.parse(out ?? "") as Said; } catch { return undefined; }
}

export const pythonNames: LookUp = async (root, { module = "", name = "" }) => {
	const r = await ask(root, module, name);
	if (!r) return undefined;
	if (r.hides) return `The project's own ${code(r.hides)} hides Python's module ${code(module.split(".")[0]!)}: \`import ${module.split(".")[0]}\` loads the project's file. Rename that file and the imports of it.`;
	if (r.single) return `${code(r.single[1])} is one file, ${code(r.single[0])}, with no modules in it.`;
	if (r.gone) {
		const [pack, missing, dir, there, near] = r.gone;
		return `${code(pack)} (${code(dir)}) has no module ${code(missing)}. ${there.length ? `It has ${list(there)}.` : "It has no modules."}${near[0] ? ` The nearest name is ${code(near[0])}.` : ""}`;
	}
	if (r.none) {
		const [found, near] = r.none;
		if (found.length) return `${code(module.split(".")[0]!)} is in the project at ${list(found)}, which is not a folder Python searches when it is started from the project's top folder.`;
		const top = module.split(".")[0]!, packages = pythonPackages(MANIFESTS);
		if (packages.declared(root, top)) return `${code(top)} is among the project's requirements and is not installed for the Python that ran. The import is right: the packages have to be installed.`;
		return `${code(top)} is no file of the project, not a part of Python and not installed.${near[0] ? ` The project has ${code(near[0])}.` : ""}`;
	}
	if (!r.file) return undefined;
	if (!name) return r.venv ? `${code(module)} is installed in the project's virtual environment only (${code(r.file)}). The Python that ran does not look there: use the environment's own, \`${r.file.split("/")[0]}/bin/python\`.` : undefined;
	if (r.sub) return `${code(name)} is a module of its own, ${code(r.sub)}: \`import ${module}.${name}\`, or \`from ${module} import ${name}\`.`;
	if (r.has) return `${code(r.file)} does define ${code(name)}, so the file was not read to that line when it was asked for: two files that import each other cause this.`;
	if (r.unsure || !r.names) return `${code(module)} is ${code(r.file)}.`;
	return `${code(module)} is ${code(r.file)}. ${held(r, name)}`;
};

/** The names a module holds, those made of the same words first, and how the nearest are declared. */
function held(r: Said, name: string): string {
	const all = r.names ?? [];
	const alike = sharingWords(name, all).slice(0, 5);
	const shown = [...alike, ...all.filter((n) => !alike.includes(n))];
	const near = [...new Set([...(r.near ?? []), ...alike])].slice(0, 3).flatMap((n) => (r.shapes?.[n] ? [`\n  ${r.shapes[n]}`] : []));
	return `${all.length ? `The names in it: ${list(shown.slice(0, 40), Math.max(0, all.length - 40))}.` : "It defines nothing."}${r.near?.[0] ? ` The nearest to ${code(name)} is ${code(r.near[0])}.` : ""}${near.length ? ` It declares:${near.join("")}` : ""}`;
}

/** Names of a plan that a module the project imports does not have. The project's own modules are left out: the plan may be
 *  about to write them. */
export async function pythonPlannedNames(root: string, text: string, sources: readonly string[]): Promise<string[]> {
	const imported = new Set<string>();
	for (const s of [...sources, text]) for (const m of s.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w., ]+))/gm)) for (const n of (m[1] ?? m[2]!).split(",")) imported.add(n.trim().split(/[.\s]/)[0]!);
	const asked = new Map<string, { module: string; name: string }>();
	const add = (module: string, name: string) => { if (name && !asked.has(`${module}.${name}`)) asked.set(`${module}.${name}`, { module, name }); };
	for (const m of text.matchAll(/\bfrom\s+([A-Za-z_][\w.]*)\s+import\s+\(?([\w, ]+)/g)) for (const n of m[2]!.split(",")) add(m[1]!, n.trim().split(/\s/)[0]!);
	for (const m of text.matchAll(/(?<![\w./-])((?:[A-Za-z_]\w*\.)+)([A-Za-z_]\w*)/g)) if (imported.has(m[1]!.split(".")[0]!) && !/^(?:py|txt|toml|cfg|json|md)$/.test(m[2]!)) add(m[1]!.slice(0, -1), m[2]!);
	const said = await Promise.all([...asked.values()].slice(0, 12).map(async ({ module, name }) => {
		const r = await ask(root, module, name);
		// A module with a class of its own name (`datetime`): which of the two is meant cannot be told.
		if (!r?.file || !r.names?.length || r.own || r.has || r.sub || r.unsure || r.names.includes(module.split(".").pop()!)) return undefined;
		return `${code(module)} has no ${code(name)}. ${held(r, name)}`;
	}));
	return said.filter((s): s is string => !!s).slice(0, 2);
}
