/** Observability-only wire-event construction (vscode-free). The capture is
 *  carried back by the adapter on ModelResponse; the kernel owns whether and
 *  when it becomes durable. */

import type { EventBody, ModelResponse } from "./contracts";

export function modelWireEvent(response: ModelResponse, turn: number, purpose?: string): EventBody | undefined {
	if (!response.wire) return undefined;
	return {
		type: "model.wire",
		turn,
		...(purpose ? { purpose } : {}),
		wire: response.wire,
		text: response.text,
		toolCalls: response.toolCalls,
		...(response.usage ? { usage: response.usage } : {}),
		...(response.reasoning ? { reasoning: response.reasoning } : {}),
		...(response.responseId ? { responseId: response.responseId } : {}),
	};
}
