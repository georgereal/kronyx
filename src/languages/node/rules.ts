/** JavaScript's and TypeScript's rule files. A new library: its JSON file, and a line here. */
import { join, type RuleFile } from "../engine/files";
import node from "./rules/node.json";
import npm from "./rules/npm.json";
import react from "./rules/react.json";
import tests from "./rules/tests.json";
import typescript from "./rules/typescript.json";

export const RULE_FILES = { react, tests, npm, node, typescript };
export const RULES = join(Object.values(RULE_FILES) as unknown as RuleFile[]);
