/**
 * A library the project does not have yet (vscode-free): what its registry says about it and how the project adds one.
 * Each language fills this in packages.ts. Only the name of a package leaves the machine, and nothing is installed here:
 * the model makes the change, so the normal approval of commands applies.
 */

/** A registry's answer: its status and text. Undefined when there is none (no network, no time). */
export type Get = (url: string) => Promise<{ status: number; text: string } | undefined>;

export interface FoundPackage {
	/** As the registry writes it. */
	name: string;
	version: string;
	about?: string;
	/** What it needs to run, when that is not the same as what is here ("Node >=22; this machine has v20.1.0"). */
	needs?: string;
}

export interface Packages {
	/** The registry, as a reader knows it. */
	registry: string;
	/** How a name is written there, when it is more than one word. */
	nameForm?: string;
	/** The project says it uses this library already. */
	declared(root: string, name: string): boolean;
	/** Part of the language itself: nothing to add. */
	builtIn(name: string): boolean | Promise<boolean>;
	/** `near`: names that exist and are like the one asked for. Undefined: the registry gave no answer. */
	lookup(root: string, name: string, get: Get): Promise<FoundPackage | { near: string[] } | undefined>;
	/** What to do so the project has it, as one instruction. */
	add(root: string, name: string, version?: string): string;
}

/** A name that can be one: letters and digits with what registries allow between them. No spaces, no path, no option. */
export const PACKAGE_NAME = /^@?[A-Za-z0-9][\w.-]*(?:[/:][A-Za-z0-9][\w.-]*)?$/;

/** `chart.js@4.4.0`, `x==1.2` and `g:a:1.0` name a version too. */
export function namedVersion(written: string): { name: string; version?: string } {
	const m = /^(@?[^@=<>~^\s]+?)(?:@|[=~<>]=|:(?=\d))\s*v?(\d[\w.+-]*)$/.exec(written);
	return m ? { name: m[1]!, version: m[2]! } : { name: written };
}

/** A version for everyone: not an alpha, a beta, a milestone or a release candidate. */
export const isRelease = (version: string): boolean => !/(?:^|[.\-_\d])(?:alpha|beta|rc|cr|m\d|snapshot|preview|ea|dev|pre|a\d|b\d)/i.test(version);

/** The newer of two versions by their numbers. */
export function newer(a: string, b: string): number {
	const [x, y] = [a, b].map((v) => (v.match(/\d+/g) ?? []).map(Number));
	for (let i = 0; i < Math.max(x!.length, y!.length); i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) - (y![i] ?? 0);
	return 0;
}

export const json = (text: string): Record<string, any> | undefined => { try { const v = JSON.parse(text); return v && typeof v === "object" ? v : undefined; } catch { return undefined; } };
export const firstSentence = (text: unknown): string | undefined => { const s = typeof text === "string" ? text.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim() : ""; return s ? (s.length > 160 ? `${s.slice(0, 159)}…` : s) : undefined; };
