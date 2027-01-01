export type Kind = "text" | "number" | "boolean";

export interface Setting {
	kind: Kind;
	default?: string | number | boolean;
	required?: boolean;
	/** Its value is never shown. */
	secret?: boolean;
}

export type Schema = Record<string, Setting>;
export type Values = Record<string, string | number | boolean | undefined>;
