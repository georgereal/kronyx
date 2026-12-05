/**
 * Text-channel tool-call recovery (vscode-free). A behaviour may recover calls a
 * model wrote into its text in its own syntax. The kernel treats recovered calls as
 * real calls: they are logged, paired, guarded and executed like any other.
 */

import type { ToolSpec } from "../contracts/ports";

export interface RecoveredCall {
	name: string;
	input: Record<string, unknown>;
}

export interface TextToolCallRecovery {
	recover(text: string, specs: readonly ToolSpec[]): { calls: RecoveredCall[]; text: string };
}
