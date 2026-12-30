/** Of the last FEW_WINDOW lines of a reply, this few different ones is a loop. */
const FEW_WINDOW = 40;
const FEW_LINES = 16;

/** Detect a cycle within one visible reply, including alternating paragraphs
 * split across arbitrary transport chunks. Never inspect tool arguments.
 * Six consecutive copies spanning at least 360 non-whitespace characters. */
export function repeatedOutput() {
	let tail = "";
	let pending = 0;
	let line = "";
	let seen = 0;
	const promises: Set<string>[] = [];
	const recent: string[] = [];
	return (delta: string): boolean => {
		// Before an exact cycle forms, the same action may be announced in
		// different words. Require consecutive first-person announcements
		// naming the same code identifier, ignoring blank lines.
		const lines = (line + delta).split("\n");
		line = lines.pop()!.slice(-512);
		for (const raw of lines) {
			seen += raw.length + 1;
			const text = raw.trim();
			if (!text) continue;
			// The same few sentences in any order (nemotron adv-focus-r26 T26: seven of them for 120,000 characters). Code
			// written out twice has many different lines; short ones, like a closing brace, are not counted.
			if (text.length >= 20) {
				recent.push(text);
				if (recent.length > FEW_WINDOW) recent.shift();
				if (recent.length === FEW_WINDOW && new Set(recent).size <= FEW_LINES) return true;
			}
			if (!/^(?:now )?(?:i['’]ll|i need to|let me|i['’]m) (?:now )?(?:add|apply|fix|edit|update|declare|change|insert|replace|write)\b/i.test(text)) {
				promises.length = 0;
				continue;
			}
			const names = new Set(text.match(/\b[a-z]\w*[A-Z_]\w+\b/g) ?? []);
			promises.push(names);
			if (promises.length > 10) promises.shift();
			if (seen >= 5500 && promises.length === 10 && [...names].some(name => promises.filter(p => p.has(name)).length >= 8)) return true;
		}
		delta = delta.replace(/\s+/g, "");
		for (let i = 0; i < delta.length;) {
			const chunk = delta.slice(i, i + 64 - pending);
			tail = (tail + chunk).slice(-6144);
			i += chunk.length;
			pending += chunk.length;
			if (pending < 64) continue;
			pending = 0;
			if (tail.length < 360) continue;
			const end = tail.slice(-32);
			for (let at = tail.lastIndexOf(end, tail.length - 32 - 60); at >= tail.length - 32 - 1024 && at >= 0; at = tail.lastIndexOf(end, at - 1)) {
				const width = tail.length - 32 - at;
				if (6 * width > tail.length) break;
				const block = tail.slice(-width);
				if (/\p{L}/u.test(block) && tail.endsWith(block.repeat(6))) return true;
			}
		}
		return false;
	};
}
