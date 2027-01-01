/** A reply that ends by saying what it is about to do, with no call in it: the work it names has not happened, and it is not
 *  a finish either (nemotron excel-focus-r2 T45, T55, T56, T58: "Let me apply this edit:" and nothing after it; four stops
 *  were judged on it). Only the end counts: what a reply says it did, offers or asks is left to the stop check. */
const VERB = "add|adjust|apply|build|change|check|compile|continue|correct|create|define|delete|do|edit|execute|find|fix|implement|insert|inspect|look|make|modify|move|open|proceed|put|read|refactor|remove|rename|replace|rerun|re-run|rewrite|run|search|send|set|split|start|switch|test|try|update|use|verify|view|write";
const ANNOUNCES = new RegExp(String.raw`(?:^|[.!:;,\n]\s*|\b(?:so|and|then|now|next|first)[, ]+)(?:i['’]?ll|i will|i['’]?m going to|i am going to|let me|let['’]s)\s+(?:(?:now|also|just|first|then|next|quickly|directly)\s+)*(?:${VERB})\b[^\n]*$`, "i");
/** Said to the user about later, or hanging on their answer. */
const OFFERS = /\?\s*$|\b(?:if you|would you|let me know|when you|once you|you can|you may|your (?:answer|approval|decision))\b/i;

/** The sentence that announces a call, or undefined. */
export function announcedCall(text: string): string | undefined {
	// Code the reply ends on belongs to the sentence in front of it: "I'll change it to:" and the new lines.
	const lines = text.replace(/\n\s*```[^\n]*\n[\s\S]*?(?:```\s*|$)$/, "").split("\n").map((l) => l.trim()).filter(Boolean);
	const last = lines.at(-1)?.replace(/^(?:[-*>#]+|\d+[.)])\s+/, "").replace(/\*\*/g, "");
	if (!last) return undefined;
	const sentence = last.split(/(?<=[.!?])\s+(?=[A-Z])/).at(-1)!;
	return ANNOUNCES.test(sentence) && !OFFERS.test(sentence) ? sentence : undefined;
}
