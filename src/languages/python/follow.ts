/** Follows one failing Python test through the project's code with sys.settrace (vscode-free). It is put in front of the
 *  tests by a `sitecustomize` module, so it holds for unittest, pytest and any command that starts them. */
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { cutAt, renderFollowed, type FollowedCall } from "../engine/follow";
import { readText } from "../engine/read";
import type { FollowPlan } from "../types";

const TRACE = String.raw`import json, os, sys

def _follow(cfg):
    import re, threading
    root, test = cfg["root"] + os.sep, cfg["file"]
    real, state, count = {}, {"on": None}, [0]

    def place(name):
        if name not in real:
            real[name] = name if name.startswith("<") else os.path.realpath(name)
        return real[name]

    def show(v, deep=True):
        try:
            if type(v).__repr__ is object.__repr__ and hasattr(v, "__dict__") and deep:
                r = type(v).__name__ + "(" + ", ".join(k + "=" + show(x, False) for k, x in vars(v).items()) + ")"
            else:
                r = re.sub(r" at 0x[0-9a-f]+", "", repr(v))
        except BaseException:
            r = "<" + type(v).__name__ + ">"
        return r if len(r) <= 140 else r[:95] + " … " + r[-40:]

    def said(arg):
        text = str(arg[1])
        return (arg[0].__name__ + (": " + text if text else ""))[:200]

    def own(frame):
        name = place(frame.f_code.co_filename)
        return name.startswith(root) and name != test and not re.search(r"/(?:site-packages|\.venv|venv|\.tox)/", name) and frame.f_code.co_flags & 1

    def done(failed):
        calls = state["on"]["calls"]
        state["on"] = None
        if failed:
            state["ended"] = True
            with open(cfg["out"], "w") as f:
                json.dump(calls, f)

    def values(frame):
        return {k: show(v) for k, v in list(frame.f_locals.items()) if not k.startswith(".")}

    def within(frame, on):
        while frame:
            if frame in on["frames"]:
                return True
            frame = frame.f_back
        return False

    def inside(frame, event, arg):
        on = state["on"]
        call = on and on["frames"].get(frame)
        if not call:
            return None
        rec = call["rec"]
        count[0] += 1
        if count[0] < 4000 and len(rec["steps"]) < 300:
            now = values(frame)
            changed = {k: v for k, v in now.items() if call["was"].get(k) != v}
            call["was"] = now
            if changed and rec["steps"]:
                rec["steps"][-1].setdefault("set", {}).update(changed)
        if event == "line":
            call["raised"] = None
            if len(rec["steps"]) < 300:
                rec["steps"].append({"line": frame.f_lineno})
        elif event == "exception":
            call["raised"] = said(arg)
            if rec["steps"] and arg[0] not in (StopIteration, StopAsyncIteration, GeneratorExit):
                rec["steps"][-1]["threw"] = call["raised"]
        elif event == "return":
            if call["raised"] and arg is None:
                rec["threw"] = call["raised"]
                # A fixture that fails ends the test before it begins.
                if on.get("setup") and rec["from"] is None and not within(frame.f_back, on):
                    done(True)
            else:
                rec["returned"] = show(arg)
        return inside

    def testing(frame, event, arg):
        on = state["on"]
        if not on:
            return None
        if event == "line":
            on["raised"] = False
        elif event == "exception":
            on["raised"] = True
            on["failed"] = on["failed"] or frame.f_lineno == cfg["line"]
        elif event == "return" and (on["raised"] or arg is None):
            done(on["raised"] or on["failed"])
        return testing

    def asked():
        # pytest names the test whose fixtures it is making.
        now = os.environ.get("PYTEST_CURRENT_TEST", "")
        return now if now.endswith(" (setup)") and re.search(r"(?:^|::)" + cfg["test"] + r"(?:\[.*\])? \(setup\)$", now, re.S) and os.path.basename(test) in now else None

    def fixture(frame, event, arg):
        on = state["on"]
        if on and on.get("setup"):
            if event == "exception":
                on["raised"] = True
            elif event == "line":
                on["raised"] = False
            elif event == "return" and on["raised"]:
                done(True)
        return fixture

    def caller(frame):
        while frame:
            if place(frame.f_code.co_filename) == test:
                return frame.f_lineno
            frame = frame.f_back

    def enter(frame, event, arg):
        if state.get("ended"):
            sys.settrace(None)
            return None
        code, on = frame.f_code, state["on"]
        if on is None or on.get("setup"):
            now = asked()
            if now and (on is None or on["setup"] != now):
                on = state["on"] = {"calls": [], "frames": {}, "raised": False, "failed": False, "frame": None, "setup": now}
            if on and code.co_name == cfg["test"] and place(code.co_filename) == test:
                on.update(frame=frame, setup=None, raised=False)
                return testing
            if on and not now and os.environ.get("PYTEST_CURRENT_TEST", "").rpartition(" (")[0] not in ("", on["setup"].rpartition(" (")[0]):
                on = state["on"] = None
            if on and place(code.co_filename) == test and code.co_flags & 1:
                return fixture
        if on is None:
            if code.co_name == cfg["test"] and place(code.co_filename) == test:
                state["on"] = {"calls": [], "frames": {}, "raised": False, "failed": False, "frame": frame}
                return testing
            return None
        if frame is on["frame"]:
            return testing
        if frame in on["frames"]:
            on["frames"][frame]["rec"].pop("returned", None)
            return inside
        if len(on["calls"]) >= 400 or not own(frame):
            return None
        args = values(frame)
        name = "" if code.co_name.startswith("<") else code.co_name
        rec = {"path": place(code.co_filename)[len(root):], "name": name, "line": code.co_firstlineno, "from": on["frame"].f_lineno if on["frame"] else caller(frame), "args": args, "steps": []}
        on["calls"].append(rec)
        on["frames"][frame] = {"rec": rec, "was": args, "raised": None}
        return inside

    threading.settrace(enter)
    sys.settrace(enter)

def _start():
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [p for p in sys.path if os.path.abspath(p or ".") != here]
    sys.modules.pop("sitecustomize", None)
    try:
        import sitecustomize
    except ImportError:
        pass
    given = os.environ.pop("KRONYX_FOLLOW", None)
    if given:
        _follow(json.loads(given))

_start()
`;

export async function followPython(root: string, command: string, test: { path: string; name: string; line: number }): Promise<FollowPlan | undefined> {
	const base = realpathSync(root);
	const name = /^(test\w*?)$/.exec(test.name)?.[1];
	if (!name) return undefined;
	// `test_size[1KB]` is told as `test_size_1KB`: the test is the one its line stands in.
	const lines = (readText(root, test.path) ?? "").split("\n");
	// A test whose fixture failed has no line of its own: the longest name that fits is the test.
	const defs = (l: string) => /^\s*(?:async\s+)?def\s+(test\w*)/.exec(l)?.[1] ?? [];
	const above = lines.slice(0, test.line).flatMap(defs).at(-1);
	const real = above && name.startsWith(above) ? above : lines.flatMap(defs).filter((d) => name === d || name.startsWith(`${d}_`)).sort((a, b) => b.length - a.length)[0];
	if (!real) return undefined;
	const dir = mkdtempSync(path.join(tmpdir(), "kronyx-follow-"));
	writeFileSync(path.join(dir, "sitecustomize.py"), TRACE);
	const cfg = JSON.stringify({ root: base, file: path.join(base, test.path), test: real, line: test.line, out: path.join(dir, "calls.json") });
	let lost = false;
	const quoted = `'${cfg.replace(/'/g, "'\\''")}'`;
	const own = /(^|[\s;&])PYTHONPATH=/;
	return {
		command: own.test(command) ? `export KRONYX_FOLLOW=${quoted}; ${command.replace(own, `$1PYTHONPATH=${dir}:`)}` : `export KRONYX_FOLLOW=${quoted} PYTHONPATH="${dir}:$PYTHONPATH"; ${command}`,
		lost: () => lost,
		read: () => {
			lost = !existsSync(path.join(dir, "calls.json"));
			try {
				const calls = JSON.parse(readFileSync(path.join(dir, "calls.json"), "utf8")) as FollowedCall[];
				return renderFollowed(calls, test.line, (p) => readText(root, p), undefined, /^[ \t]*(?:async\s+)?def\s+(\w+)[^\n]*\n/gm, cutAt(calls, { calls: 400, steps: 300 }));
			} catch { return undefined; } finally { rmSync(dir, { recursive: true, force: true }); }
		},
	};
}
