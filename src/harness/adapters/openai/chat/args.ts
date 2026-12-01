/** Parses streamed tool arguments. Malformed JSON — trailing garbage, truncation, trailing commas — is salvaged best-effort so execution can proceed; only unsalvageable input degrades to the raw string, which the ledger reports as an input error. */

import { salvageJson } from "../../../../agent/jsonSalvage";

export function parseArguments(args: string): unknown {
	if (!args.trim()) return {};
	const salvaged = salvageJson(args);
	return salvaged !== undefined ? salvaged : args;
}
