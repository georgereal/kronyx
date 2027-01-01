/** Packages from npm: what the registry says, and the project's own package manager to add one. */
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { firstSentence, json, type Packages } from "../engine/packages";
import { readText } from "../engine/read";

const REGISTRY = "https://registry.npmjs.org";
const MANAGERS: ReadonlyArray<readonly [lock: string, add: string]> = [["pnpm-lock.yaml", "pnpm add"], ["yarn.lock", "yarn add"], ["bun.lock", "bun add"], ["bun.lockb", "bun add"]];

/** The lowest major version an `engines` range allows, where it is a plain lower bound. */
const lowest = (range: unknown): number | undefined => { const m = typeof range === "string" ? /^\s*(?:>=|\^|~)?\s*v?(\d+)(?:\.\d+)*(?:\.x)?\s*$/.exec(range) : null; return m ? Number(m[1]) : undefined; };

export const nodePackages: Packages = {
	registry: "npm",
	// npm has packages under some of these names, and they are not the ones meant.
	builtIn: (name) => name.startsWith("node:") || builtinModules.includes(name),
	declared: (root, name) => { const p = json(readText(root, "package.json") ?? ""); return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((k) => p?.[k]?.[name] !== undefined); },
	lookup: async (_root, name, get) => {
		const url = `${REGISTRY}/${name.replace("/", "%2F")}/latest`;
		const said = await get(url);
		const p = said?.status === 200 ? json(said.text) : undefined;
		if (typeof p?.version === "string") {
			const from = lowest(p.engines?.node);
			return { name: String(p.name ?? name), version: p.version, ...(firstSentence(p.description) ? { about: firstSentence(p.description)! } : {}), ...(from && from > Number(process.versions.node.split(".")[0]) ? { needs: `Node ${p.engines.node}; this machine has ${process.version}` } : {}) };
		}
		if (said?.status !== 404) return undefined;
		const found = await get(`${REGISTRY}/-/v1/search?text=${encodeURIComponent(name)}&size=3`);
		const near = found?.status === 200 ? (json(found.text)?.objects as Array<{ package?: { name?: string } }> | undefined) ?? [] : [];
		return { near: near.flatMap((o) => (o.package?.name ? [o.package.name] : [])) };
	},
	add: (root, name, version) => `run \`${MANAGERS.find(([lock]) => existsSync(path.join(root, lock)))?.[1] ?? "npm install"} ${name}${version ? `@${version}` : ""}\``,
};
