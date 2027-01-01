import type { Schema, Values } from "./types.js";

export interface Sources {
	file?: Record<string, unknown>;
}

/** The value of every setting: from the file, else its default. */
export function loadSettings(schema: Schema, { file = {} }: Sources = {}): Values {
	const values: Values = {};
	for (const [key, setting] of Object.entries(schema)) {
		values[key] = (file[key] as Values[string]) ?? setting.default;
	}
	return values;
}
