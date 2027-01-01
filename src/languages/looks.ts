/** What the harness may look up after a failed command, in every language (vscode-free). */
import { lookUp, looksFor, type Found, type Look, type LookUp } from "./engine/looks";
import gradle from "./java/rules/gradle.json";
import java from "./java/rules/java.json";
import maven from "./java/rules/maven.json";
import spring from "./java/rules/spring.json";
import { nodeHome } from "./node/home";
import { nodeNames } from "./node/names";
import node from "./node/rules/node.json";
import typescript from "./node/rules/typescript.json";
import other from "./other/tools.json";
import { activeVenv } from "./python/venv";
import { pythonHome } from "./python/home";
import { pythonNames } from "./python/names";
import python from "./python/rules/python.json";

export const LOOKS: readonly Look[] = [maven, gradle, java, spring, typescript, node, python, other].flatMap((f) => (f as unknown as { looks?: Look[] }).looks ?? []);
export const LOOK_UPS: Readonly<Record<string, LookUp>> = { nodeHome, nodeNames, pythonHome, pythonNames };

/** Looks up what this failed output asks for. `done`: what was already looked up on this code; at most `max` new ones. */
export async function lookedUp(root: string, output: string, done: Set<string>, max = 2): Promise<Found[]> {
	const due = looksFor(LOOKS, output).filter((l) => !done.has(l.key)).slice(0, max);
	for (const l of due) done.add(l.key);
	return (await Promise.all(due.map((l) => lookUp(root, l, LOOK_UPS, { ...process.env, ...activeVenv(root) }).catch(() => undefined)))).filter((f): f is Found => !!f);
}
