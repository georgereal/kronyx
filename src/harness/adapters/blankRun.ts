/** A run of blank space longer than this is a stuck model, not layout. */
const MAX_BLANK_RUN = 200;

/** Passes text through and drops the rest of a long run of blank space, across chunks. A reply of 84,000 newlines (nemotron
 *  csv-input, 2026-12-27) otherwise goes into the log and back to the model on every later turn. */
export function blankRunFilter(): (chunk: string) => string {
	let blank = 0;
	return (chunk) => {
		let out = "";
		for (const ch of chunk) {
			blank = /\s/.test(ch) ? blank + 1 : 0;
			if (blank <= MAX_BLANK_RUN) out += ch;
		}
		return out;
	};
}
