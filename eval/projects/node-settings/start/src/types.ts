export type Kind = "text" | "number" | "boolean";

export interface Setting {
	kind: Kind;
	default?: string | number | boolean;
}

export type Schema = Record<string, Setting>;
export type Values = Record<string, string | number | boolean | undefined>;
