/** Exact wire capture assembly for the OpenAI-compatible ports. Capture is
 *  opt-in because the request body duplicates the full prompt in the durable log. */

import type { TurnOutcome } from "../../../agent/openaiWire";
import type { WireCapture } from "../../core/contracts";
import type { OpenAIPortConfig } from "./types";

export function wireCaptureOf(args: {
	config: OpenAIPortConfig;
	shape: WireCapture["shape"];
	endpoint: string;
	body: unknown;
	accepted: unknown;
	turn: TurnOutcome;
}): WireCapture | undefined {
	if (!args.config.captureWire) return undefined;
	return {
		shape: args.shape,
		endpoint: args.endpoint,
		request: ((args.accepted ?? args.body) ?? {}) as Record<string, unknown>,
		...(args.turn.terminalResponse ? { response: args.turn.terminalResponse } : {}),
		responseMode: args.shape === "chat" ? "reconstructed" : "terminal",
	};
}
