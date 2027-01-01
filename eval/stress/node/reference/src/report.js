import { low } from "./stock.js";

export function report(items, limit) {
	const names = low(items, limit);
	return names.length ? `LOW (${names.length}): ${names.join(", ")}` : "Nothing is low";
}
