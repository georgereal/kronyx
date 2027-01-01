import { readFileSync } from "node:fs";
import { readItems } from "./items.js";
import { report } from "./report.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const given = args.find((a) => a.startsWith("--limit="));
if (!file) {
	console.error("usage: node src/cli.js <file> [--limit=N]");
	process.exit(2);
}
const limit = () => { try { return JSON.parse(readFileSync("limits.json", "utf8")).limit; } catch { return 10; } };
console.log(report(readItems(file), given ? Number(given.slice(8)) : limit()));
