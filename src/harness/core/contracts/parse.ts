/**
 * Validators for the on-disk / wire format (vscode-free). Every parser throws
 * SchemaError with the offending path so a corrupt log fails loudly, never silently.
 */

import { coerceJsonText } from "../../../agent/jsonSalvage";

export class SchemaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SchemaError";
	}
}


/** Compact description of what was actually received — object keys, array
 * length, or a truncated preview. Model-facing errors need this: "expected an
 * object" alone leaves the model guessing what it sent. */
const describe = (value: unknown): string => {
	if (value === undefined) return "missing";
	if (value === null) return "null";
	if (Array.isArray(value)) return `an array (${value.length} items)`;
	if (typeof value === "object") {
		const keys = Object.keys(value as object);
		return `an object with keys: ${keys.slice(0, 12).join(", ") || "(none)"}${keys.length > 12 ? "…" : ""}`;
	}
	if (typeof value === "string") return `a string: ${JSON.stringify(value.length > 80 ? value.slice(0, 80) + "…" : value)}`;
	return `${typeof value}: ${JSON.stringify(value)}`;
};

/** Why a string argument could not be read as the structure the schema asks for: the parser's own position. */
const notJson = (value: string, kind: "an array" | "an object"): string => {
	let at = "";
	try {
		JSON.parse(value);
	} catch (e) {
		const m = /position (\d+)/.exec(String((e as Error).message));
		if (m) at = ` (JSON breaks at character ${m[1]}: ${JSON.stringify(value.slice(Math.max(0, Number(m[1]) - 30), Number(m[1]) + 10))})`;
	}
	return `a string that is not ${kind} of valid JSON${at}`;
};

/** Models often send structured arguments as JSON text (`"tasks": "[{...}]"`). Read them when the text can be
 *  repaired into the right kind; otherwise refuse with the position where the text breaks. */
export const expectObject = (value: unknown, path: string): Record<string, unknown> => {
	if (typeof value === "string") {
		const coerced = coerceJsonText(value, "object");
		if (coerced === undefined) throw new SchemaError(`${path}: expected an object, got ${notJson(value, "an object")}`);
		return coerced as Record<string, unknown>;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SchemaError(`${path}: expected an object, got ${describe(value)}`);
	return value as Record<string, unknown>;
};

export const expectArray = (value: unknown, path: string): unknown[] => {
	if (typeof value === "string") {
		const coerced = coerceJsonText(value, "array");
		if (coerced === undefined) throw new SchemaError(`${path}: expected an array, got ${notJson(value, "an array")}`);
		return coerced as unknown[];
	}
	if (!Array.isArray(value)) throw new SchemaError(`${path}: expected an array, got ${describe(value)}`);
	return value;
};

export const expectString = (value: unknown, path: string, { allowEmpty = false } = {}): string => {
	if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
		throw new SchemaError(`${path}: expected a ${allowEmpty ? "" : "non-empty "}string, got ${describe(value)}`);
	}
	return value;
};

export const expectBoolean = (value: unknown, path: string): boolean => {
	if (value === "true" || value === "false") return value === "true";
	if (typeof value !== "boolean") throw new SchemaError(`${path}: expected a boolean, got ${describe(value)}`);
	return value;
};

export const expectOptionalString = (value: unknown, path: string): string | undefined =>
	value === undefined ? undefined : expectString(value, path);

export const expectStringArray = (value: unknown, path: string): string[] => {
	const list = expectArray(value, path);
	if (list.some((v) => typeof v !== "string")) throw new SchemaError(`${path}: expected an array of strings, got ${describe(value)}`);
	return list as string[];
};

export const expectInteger = (value: unknown, path: string, min = 0): number => {
	const n = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
	if (typeof n !== "number" || !Number.isInteger(n) || n < min) throw new SchemaError(`${path}: expected an integer >= ${min}, got ${describe(value)}`);
	return n;
};

export const expectOneOf = <T extends string>(value: unknown, options: readonly T[], path: string): T => {
	if (typeof value !== "string" || !(options as readonly string[]).includes(value)) {
		throw new SchemaError(`${path}: expected one of ${options.join(", ")}, got ${describe(value)}`);
	}
	return value as T;
};
