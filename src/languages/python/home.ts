/** Where a name nothing defined belongs: the project's own files, a class of the same file, or a module of Python's
 *  (vscode-free). Project files are parsed, never run. Python's own modules from a fixed list are loaded, to see what they
 *  hold: many are not written in Python and have no source to read. */
import { readOnly, type LookUp } from "../engine/looks";

const SCRIPT = `import ast,sys,os,json,importlib
name,src=sys.argv[1],sys.argv[2]
cwd=os.getcwd()
OWN="os os.path sys re json csv io math time datetime random string itertools functools collections collections.abc operator pathlib shutil tempfile subprocess decimal fractions statistics typing dataclasses enum abc contextlib copy textwrap unittest unittest.mock logging argparse hashlib hmac secrets uuid base64 struct threading queue asyncio concurrent.futures urllib.parse urllib.request http zoneinfo calendar heapq bisect zlib gzip zipfile sqlite3 inspect warnings traceback types weakref glob fnmatch pprint difflib configparser socket platform html".split()
def tree(f):
    try: return ast.parse(open(f,encoding="utf-8").read())
    except Exception: return None
def tops(t):
    o=set()
    for s in t.body:
        if isinstance(s,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)): o.add(s.name)
        elif isinstance(s,(ast.Assign,ast.AnnAssign)): o|={n.id for n in ast.walk(s) if isinstance(n,ast.Name) and isinstance(n.ctx,ast.Store)}
    return o
r={"own":[],"std":[],"method":[],"line":[],"mods":[]}
used=set()
n=0
for d,ds,fs in os.walk(cwd):
    ds[:]=[x for x in ds if not x.startswith(".") and x not in ("node_modules","venv","build","dist","__pycache__")]
    for x in sorted(fs):
        n+=1
        if x==name+".py" or x=="__init__.py" and os.path.basename(d)==name: r["mods"].append(os.path.relpath(os.path.join(d,x),cwd))
        if not x.endswith(".py") or n>3000: continue
        f=os.path.join(d,x);t=tree(f)
        if not t: continue
        rel=os.path.relpath(f,cwd)
        mine=os.path.abspath(f)==os.path.abspath(src) if src else False
        for s in ast.walk(t):
            if isinstance(s,(ast.Import,ast.ImportFrom)) and not mine and not getattr(s,"level",0):
                for a in s.names:
                    if (a.asname or a.name)==name: r["line"].append([rel,ast.unparse(type(s)(names=[a],**({"module":s.module,"level":0} if isinstance(s,ast.ImportFrom) else {})))])
            if isinstance(s,ast.Import): used|={a.name for a in s.names}
            elif isinstance(s,ast.ImportFrom) and s.module and not s.level: used.add(s.module)
            elif mine and isinstance(s,ast.ClassDef) and any(isinstance(m,(ast.FunctionDef,ast.AsyncFunctionDef)) and m.name==name for m in s.body): r["method"].append(s.name)
            if mine and isinstance(s,ast.Import) :
                for a in s.names: r.setdefault("has",[]).append(a.asname or a.name)
        if name in tops(t) and not mine and "test" not in os.path.basename(rel).lower(): r["own"].append(rel)
if name in sys.stdlib_module_names: r["module"]=name
for m in OWN:
    try: o=importlib.import_module(m)
    except Exception: continue
    if name in getattr(o,"__all__",dir(o)) and not name.startswith("_"):
        v=getattr(o,name,None);home=getattr(v,"__module__",None)
        if isinstance(v,type(sys)): continue
        # Handed on from another module of the list: that one is the place.
        if isinstance(home,str) and home!=m and home in OWN: continue
        r["std"].append(m)
r["used"]=sorted(used)
print(json.dumps(r))`;

interface Said { own: string[]; std: string[]; method: string[]; line: [string, string][]; mods: string[]; module?: string; used: string[]; has?: string[] }
const code = (t: string) => `\`${t}\``;
/** The name a file is imported by, from the project's top folder or its `src`. */
const moduleOf = (file: string) => file.replace(/^src\//, "").replace(/(?:\/__init__)?\.py$/, "").replaceAll("/", ".");

export const pythonHome: LookUp = async (root, { name = "", from = "" }) => {
	if (!/^[A-Za-z_]\w*$/.test(name)) return undefined;
	const out = await readOnly("python3", ["-I", "-B", "-c", SCRIPT, name, from], root);
	// The file is named: the model may have changed several.
	const here = from ? code(from.split("/").pop()!) : "the file that uses it";
	let r: Said;
	try { r = JSON.parse(out ?? "") as Said; } catch { return undefined; }
	if (r.method.length === 1) return `${code(name)} is a method of the class ${code(r.method[0]!)} in the same file: inside that class it is called as ${code(`self.${name}`)}, elsewhere on an object of it.`;
	if (r.line.length) return `${code(name)} is not imported in ${here}. ${code(r.line[0]![0])} has it with ${code(r.line[0]![1])}: add that line.`;
	if (r.own.length) return `${code(name)} is defined in ${r.own.slice(0, 3).map(code).join(", ")} and not imported in ${here}.${r.own.length === 1 ? ` Add ${code(`from ${moduleOf(r.own[0]!)} import ${name}`)}, in the form the project's other imports have.` : ""}`;
	if (r.mods.length === 1) { const [last, ...up] = moduleOf(r.mods[0]!).split(".").reverse(); return `${code(name)} is the project's own module ${code(r.mods[0]!)} and not imported in ${here}. Add ${code(up.length ? `from ${up.reverse().join(".")} import ${last}` : `import ${last}`)}, in the form the project's other imports have.`; }
	if (r.module) return `${code(name)} is a module of Python's own and not imported in ${here}. Add ${code(`import ${name}`)}.`;
	// What the project works with already comes first; beyond that, a name many modules have says nothing.
	const near = r.std.filter((m) => r.used.includes(m));
	const there = near.length ? near : r.std;
	if (!there.length || there.length > 3) return undefined;
	const way = (m: string) => (r.has?.includes(m) ? `write ${code(`${m}.${name}`)}` : `add ${code(`from ${m} import ${name}`)}`);
	return there.length === 1 ? `${code(name)} is in Python's own module ${code(there[0]!)}, and its bare name finds nothing here: ${way(there[0]!)}.` : `${code(name)} is in ${there.map(code).join(" and in ")}, both Python's own, and its bare name finds nothing here. For the one that is meant, ${there.map(way).join(", or ")}.`.replace("both Python's own", there.length > 2 ? "all Python's own" : "both Python's own");
};
