/** Packages from PyPI: what it says, and where this project writes down what it needs. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { firstSentence, json, type Packages } from "../engine/packages";
import { readText } from "../engine/read";
import { requirementsIn } from "./libraryGuide";

export const MANIFESTS = ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "setup.cfg", "Pipfile"];

/** PyPI reads `Foo_Bar`, `foo.bar` and `foo-bar` as one name. */
const same = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");

export function pythonPackages(manifests: readonly string[]): Packages {
	const files = (root: string) => Object.fromEntries(manifests.flatMap((f) => { const t = readText(root, f); return t === undefined ? [] : [[f, t]]; }));
	return {
		registry: "PyPI",
		// PyPI has old copies of some of them (`dataclasses`, `asyncio`).
		builtIn: (name) => new Promise((done) => { execFile("python3", ["-I", "-c", "import sys;print(sys.argv[1] in sys.stdlib_module_names)", name], { timeout: 5_000 }, (_e, out) => done(String(out).trim() === "True")); }),
		declared: (root, name) => {
			const texts = files(root);
			// Poetry writes one line for each: `requests = "^2.31"`.
			const poetry = [...(texts["pyproject.toml"] ?? "").matchAll(/^\[tool\.poetry(?:\.group\.[\w-]+)?\.(?:dev-)?dependencies\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm)].flatMap((m) => [...m[1]!.matchAll(/^([A-Za-z0-9][\w.-]*)\s*=/gm)].map((x) => x[1]!));
			return [...requirementsIn(texts), ...poetry].some((d) => same(d) === same(name));
		},
		lookup: async (_root, name, get) => {
			const said = await get(`https://pypi.org/pypi/${same(name)}/json`);
			const info = said?.status === 200 ? json(said.text)?.info : undefined;
			if (typeof info?.version === "string") return { name: String(info.name ?? name), version: info.version, ...(firstSentence(info.summary) ? { about: firstSentence(info.summary)! } : {}), ...(info.requires_python ? { needs: `Python ${info.requires_python}` } : {}) };
			// PyPI has no search to ask for names like it.
			return said?.status === 404 ? { near: [] } : undefined;
		},
		add: (root, name, version) => {
			const has = (f: string) => existsSync(path.join(root, f));
			if (has("uv.lock")) return `run \`uv add ${name}${version ? `==${version}` : ""}\``;
			if (has("poetry.lock")) return `run \`poetry add ${name}${version ? `@${version}` : ""}\``;
			const python = [".venv", "venv"].map((d) => `${d}/bin/python`).find(has) ?? "python3";
			const line = `${name}${version ? `==${version}` : ""}`;
			if (!has("requirements.txt") && has("pyproject.toml")) return `add "${line}" to \`dependencies\` in pyproject.toml and run \`${python} -m pip install "${line}"\``;
			return `${has("requirements.txt") ? "add the line" : "create requirements.txt with the line"} \`${line}\`${has("requirements.txt") ? " to requirements.txt" : ""} and run \`${python} -m pip install -r requirements.txt\``;
		},
	};
}
