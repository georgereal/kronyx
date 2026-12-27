/** The build commands of every language, for the capability table (vscode-free). Apart from index.ts so that the table,
 *  which is read while modules load, needs no language to be ready. */
import { JAVA_COMMANDS } from "./java/commands";
import type { CapabilityEntry } from "./types";

export const LANGUAGE_COMMANDS: readonly CapabilityEntry[] = [...JAVA_COMMANDS];
