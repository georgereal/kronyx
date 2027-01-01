/** A module's feature the project does not use yet, read from its source, its docstrings and its readme (vscode-free). The
 *  files are parsed, never imported. */
import { readmeExample, renderGuide, sharedNames, type Guide, type GuideMember, type GuideType } from "../engine/guide";
import { readOnly } from "../engine/looks";
import { sharingWords, wordsOf } from "../engine/near";

const SCRIPT = `import ast,sys,os,glob,json,re
want=sys.argv[1];cwd=os.getcwd()
site=[p for d in (".venv","venv") for p in glob.glob(os.path.join(cwd,d,"lib","python*","site-packages"))]+[p for p in sys.path if "site-packages" in p]
std=[p for p in sys.path if p and "site-packages" not in p]
norm=lambda s:re.sub(r"[-_.]+","-",s).lower()
mod=want;dist=None
for s in site:
    for d in glob.glob(os.path.join(s,"*.dist-info")):
        name=os.path.basename(d).split("-")[0]
        try: tops=open(os.path.join(d,"top_level.txt")).read().split()
        except OSError: tops=[]
        if norm(name)==norm(want) or want in tops:
            dist=d
            if tops and want not in tops: mod=[t for t in tops if not t.startswith("_")][0]
            break
    if dist: break
def at(d,n):
    for f in (os.path.join(d,*n.split("."),"__init__.py"),os.path.join(d,*n.split("."))+".py"):
        if os.path.isfile(f): return f
f=next((x for d in site+std for x in [at(d,mod)] if x),None)
if not f: print("{}");sys.exit()
types={};names=[];docs=[]
u=lambda x:ast.unparse(x) if x is not None else ""
def member(s,cls=None):
    a=s.args;pos=a.posonlyargs+a.args;deco=[u(d) for d in s.decorator_list]
    drop=1 if cls and "staticmethod" not in deco else 0
    need=pos[drop:len(pos)-len(a.defaults)]+[k for k,d in zip(a.kwonlyargs,a.kw_defaults) if d is None]
    ctor=bool(cls) and s.name=="__init__";show=cls if ctor else s.name
    sig=re.sub(r"^(self|cls)(, )?","",u(a)) if drop else u(a)
    ret=u(s.returns).strip("'\\"")
    if ret=="Self" and cls: ret=cls
    m={"name":show,"params":[u(p.annotation).strip("'\\"") for p in need],"line":("" if ctor else "def ")+show+"("+sig+")"+(" -> "+ret if ret and not ctor else ""),"call":show+"("+", ".join(p.arg for p in need)+")"}
    said=ast.get_docstring(s)
    if said: m["doc"]=re.split(r"\\n\\s*(?:>>>|Examples?:?\\s*\\n)",said)[0].strip()
    if ctor: m["ctor"]=True
    elif ret: m["returns"]=ret
    if cls and ("classmethod" in deco or "staticmethod" in deco): m["static"]=True
    if not cls: m["free"]=True
    return m
def load(f,only,depth):
    try: t=ast.parse(open(f,encoding="utf-8").read())
    except (OSError,SyntaxError): return
    doc=ast.get_docstring(t)
    if doc: docs.append(doc)
    for s in t.body:
        n=getattr(s,"name",None)
        if n and not n.startswith("_"):
            own=only is None or n in only
            if isinstance(s,(ast.FunctionDef,ast.AsyncFunctionDef)):
                types.setdefault(n,{"name":n,"short":n,"supers":[],"members":[member(s)]});names.extend([n] if own else [])
            elif isinstance(s,ast.ClassDef):
                ms=[member(m,n) for m in s.body if isinstance(m,(ast.FunctionDef,ast.AsyncFunctionDef)) and (m.name=="__init__" or not m.name.startswith("_")) and not any(u(d).endswith((".setter","property",".deleter")) for d in m.decorator_list)]
                types.setdefault(n,{"name":n,"short":n,"supers":[u(b) for b in s.bases],"members":ms,"doc":re.split(r"\\n\\s*(?:>>>|Examples?:?\\s*\\n)",ast.get_docstring(s) or "")[0].strip()});names.extend([n] if own else [])
            else: continue
            if not own: continue
            doc=ast.get_docstring(s)
            if doc: docs.append(doc)
            if isinstance(s,ast.ClassDef): docs.extend(d for m in s.body if isinstance(m,ast.FunctionDef) for d in [ast.get_docstring(m)] if d)
        elif isinstance(s,ast.ImportFrom) and depth<3 and (s.level or (s.module or "").split(".")[0]==mod.split(".")[0]):
            base=os.path.dirname(f)
            for _ in range(max(0,s.level-1)): base=os.path.dirname(base)
            if not s.level: base=os.path.dirname(os.path.dirname(at(next(d for d in site+std if at(d,mod.split(".")[0])),mod.split(".")[0])))
            g=at(base,s.module) if s.module else None
            if g: load(g,None if s.names[0].name=="*" else [a.name for a in s.names],depth+1)
load(f,None,0)
blocks=[]
for d in docs:
    for part in re.split(r"\\n\\s*\\n",d):
        code=[l.strip()[4:] for l in part.split("\\n") if re.match(r"\\s*(>>>|\\.\\.\\.) ",l)]
        if code: blocks.append("\\n".join(code))
readme=""
if dist:
    try: readme=open(os.path.join(dist,"METADATA"),encoding="utf-8").read().split("\\n\\n",1)[1]
    except (OSError,IndexError): pass
for m in re.finditer(r"(?:\\.\\. code(?:-block)?:: python|::)\\n((?:[ \\t]*\\n|[ \\t]+\\S.*\\n)+)",readme+"\\n"):
    b=m.group(1).strip("\\n").split("\\n");p=min((len(l)-len(l.lstrip()) for l in b if l.strip()),default=0)
    blocks.append("\\n".join(l[p:] for l in b).strip())
version=(re.search(r"^Version: (.*)$",open(os.path.join(dist,"METADATA"),encoding="utf-8").read(),re.M) or [0,""])[1] if dist else ""
print(json.dumps({"module":mod,"version":version,"names":list(dict.fromkeys(names)),"types":types,"readme":readme[:200000],"blocks":blocks[:200]}))`;

interface Said { module?: string; version: string; names: string[]; types: Record<string, Omit<GuideType, "members"> & { members: GuideMember[] }>; readme: string; blocks: string[] }

/** The names of the packages the project's own files ask for. */
export function requirementsIn(files: Readonly<Record<string, string>>): string[] {
	const out = new Set<string>();
	for (const [f, text] of Object.entries(files)) {
		if (/\.txt$/.test(f)) for (const m of text.matchAll(/^\s*([A-Za-z0-9][\w.-]*)/gm)) out.add(m[1]!);
		else for (const list of text.matchAll(/(?:dependencies|^\s*[\w-]+)\s*=\s*\[([^\]]*)\]/gm)) for (const m of list[1]!.matchAll(/["']([A-Za-z0-9][\w.-]*)/g)) out.add(m[1]!);
	}
	return [...out];
}

/** Undefined when the text needs nothing of a module that the project does not use already. */
export async function pythonGuide(root: string, text: string, sources: readonly string[], requirements: readonly string[], done: ReadonlySet<string>, beside = false): Promise<Guide | undefined> {
	const all = sources.join("\n");
	const imports = (s: string) => new Set([...s.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w., ]+))/gm)].flatMap((m) => (m[1] ?? m[2]!).split(",").map((n) => n.trim().split(/\s/)[0]!)));
	const used = imports(all);
	const asked = new Map<string, string[]>();
	const want = (module: string, name?: string) => { const l = asked.get(module) ?? []; if (name) l.push(name); asked.set(module, l); };
	for (const m of text.matchAll(/\bfrom\s+([A-Za-z_][\w.]*)\s+import\s+\(?([\w, ]+)/g)) for (const n of m[2]!.split(",")) want(m[1]!, n.trim().split(/\s/)[0]!);
	for (const m of text.matchAll(/(?<!from\s+[\w.]+\s+)\bimport\s+([A-Za-z_][\w.]*)/g)) want(m[1]!.replace(/\.$/, ""));
	for (const r of requirements) if (new RegExp(`(?<![\\w-])${r.replace(/\W/g, "\\$&")}(?![\\w-])`, "i").test(text)) want(r);
	for (const module of [...asked.keys()]) for (const m of text.matchAll(new RegExp(`(?<![\\w./-])${module.replace(/\W/g, "\\$&")}\\.([A-Za-z_]\\w*)`, "g"))) if (!/^(?:py|txt|toml|cfg|json|md)$/.test(m[1]!)) want(module, m[1]!);
	// The packages in use that are not its own and not the standard library's.
	if (beside) { asked.clear(); for (const r of requirements) if (used.has(r) || used.has(r.replace(/-/g, "_")) || used.has(r.replace(/-/g, ""))) want(r); }
	for (const [module, given] of [...asked].slice(0, 4)) {
		const names = given.filter((n) => !new RegExp(`\\b${n}\\b`).test(all));
		if (!beside && used.has(module) && !names.length) continue;
		const out = await readOnly("python3", ["-I", "-B", "-c", SCRIPT, module], root);
		let r: Said;
		try { r = JSON.parse(out ?? "") as Said; } catch { continue; }
		if (!r.module || (!beside && used.has(r.module) && !names.length)) continue;
		const types = new Map(Object.entries(r.types));
		const known = r.names.filter((n) => types.get(n)?.members.length);
		const coded = [...(text.match(/`[^`\n]+`/g) ?? []), ...(text.match(/(?<=[a-z,] )[A-Z]\w+/g) ?? [])].join(" ");
		const words = new Set((text.replace(new RegExp(module.replace(/\W/g, "\\$&"), "gi"), " ").match(/[A-Za-z]{3,}/g) ?? []).flatMap((w) => [w.toLowerCase(), ...wordsOf(w)]));
		const direct = names.flatMap((n) => (known.includes(n) ? [n] : sharingWords(n, known).slice(0, 2)));
		const guessed = direct.length ? [] : beside ? sharedNames(text, known.filter((n) => !done.has(n) && !new RegExp(`\\b${n}\\b`).test(all))) : known.filter((n) => wordsOf(n).length && wordsOf(n).every((w) => words.has(w)) && (wordsOf(n).length > 1 || new RegExp(`\\b${n}\\b`).test(coded))).sort((a, b) => a.length - b.length).slice(0, 2);
		const wanted = [...new Set([...direct, ...guessed])].slice(0, 3).filter((n) => !done.has(n));
		if (!wanted.length && (beside || done.has(r.module))) continue;
		const example = readmeExample(`${r.readme}\n${r.blocks.map((b) => `\`\`\`python\n${b}\n\`\`\``).join("\n")}`, wanted, r.module);
		const guide = renderGuide({ wanted, types, shown: done, ...(wanted.length ? { beside: { of: r.module, names: known } } : {}), library: `${r.module}${r.version ? ` ${r.version}` : ""}`, ...(example ? { example: { from: `${r.module}'s own documentation`, text: example } } : {}) });
		if (guide) return guide;
	}
	return undefined;
}
