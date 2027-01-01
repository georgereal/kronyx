/** Downloads of every build tool the harness knows (vscode-free). */
import { fetchFailureIn, fetchRunning, versionsIn, type FetchFailure, type ToolVersion } from "./engine/fetch";
import { TOOLS } from "./tools";

export type { FetchFailure, ToolVersion } from "./engine/fetch";
export const fetchFailure = (output: string | undefined): FetchFailure | undefined => (output ? fetchFailureIn(TOOLS, output) : undefined);
export const isFetching = (output: string): boolean => fetchRunning(TOOLS, output);
export const toolVersions = (root: string): ToolVersion[] => versionsIn(TOOLS, root);
