import { readFileSync } from "node:fs";

/** The items of a stock file: a JSON list of { "name": "bolt", "count": 3 }. */
export function readItems(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}
