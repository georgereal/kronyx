import type { Schema, Setting, Values } from "./types.js";

export interface Sources {
	file?: Record<string, unknown>;
	env?: Record<string, string | undefined>;
}

export class SettingsError extends Error {
	constructor(readonly problems: string[]) {
		super(`the settings are wrong: ${problems.join("; ")}`);
		this.name = "SettingsError";
	}
}

const TYPES = { text: "string", number: "number", boolean: "boolean" } as const;
const envName = (key: string) => `APP_${key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`;

function fromText(kind: Setting["kind"], text: string): Values[string] {
	if (kind === "text") return text;
	if (kind === "number") return text.trim() && Number.isFinite(Number(text)) ? Number(text) : undefined;
	return ({ true: true, "1": true, false: false, "0": false } as Record<string, boolean>)[text.toLowerCase()];
}

/** The value of every setting: from env, else the file, else its default. */
export function loadSettings(schema: Schema, { file = {}, env = {} }: Sources = {}): Values {
	const values: Values = {};
	const problems: string[] = [];
	for (const [key, setting] of Object.entries(schema)) {
		const text = env[envName(key)];
		const given = text ?? file[key];
		if (given === undefined) {
			values[key] = setting.default;
			if (setting.required && setting.default === undefined) problems.push(`${key} is required`);
			continue;
		}
		const value = text !== undefined ? fromText(setting.kind, text) : typeof given === TYPES[setting.kind] ? (given as Values[string]) : undefined;
		if (value === undefined) problems.push(`${key} is no ${setting.kind}${setting.secret ? "" : `: ${JSON.stringify(given)}`}`);
		values[key] = value;
	}
	for (const key of Object.keys(file)) if (!Object.hasOwn(schema, key)) problems.push(`${key} is not a setting`);
	if (problems.length) throw new SettingsError(problems);
	return values;
}
