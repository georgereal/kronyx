/** Next asks whether the code already does it; the answer counts the first time (nemotron tiers-r2-java-slug T9-T16). */
import { describe, expect, it } from "vitest";
import replies from "./fixtures/inPlaceReplies.json";
import { saysInPlace } from "../../src/harness/tools/inPlace";

describe("a reply that says it is in place", () => {
	const yes = [
		"The code already handles both requirements:\n- Null/empty title returns empty string (lines 22-23)\n- Leading/trailing hyphens are removed (lines 37-38)\n\n",
		"Looking at the current code in `Titles.java`, both requirements are already handled:\n\n- **Null/empty title returns empty**: Lines 22-23 handle this with `if (title == null || title.isEmpty()) return \"\";`\n- **No leading or trailing hyphen**: Lines 37-38 strip them\n\nThe code already implements r2 fully. Let me verify the tests pass:",
		"r2 is in place.",
		"The code already does all of this.",
	];
	it.each(yes)("%s", (t) => expect(saysInPlace(t, ["r2"])).toBe(true));
	it("the replies of two live runs, whole", () => {
		const said = Object.entries(replies).filter(([, t]) => saysInPlace(t, ["r2"])).map(([k]) => k);
		// r3-T14 only announces: "Let me verify the current implementation handles all r2 requirements …".
		expect(said).toEqual(Object.keys(replies).filter((k) => k !== "r3-T14"));
	});
	const no = [
		"Let me verify the current implementation handles all r2 requirements by checking the code.",
		"The code already handles null but not the dash.",
		"The code already handles all of r2. I still need to add a test.",
		"Once the check is added, all of it is covered.",
		"",
		"The change is made.",
		"Let me run the tests.",
		"The code already handles null, but the trailing dash is missing.",
		"The code already handles null. The dash at the end is not handled yet.",
		"Is all of this already done?",
		"All tests fail, so I will add the null check.",
		"The code doesn't already do all of this.",
		"r1 is already fully implemented.",
		"I need to add what the code does not already cover.",
	];
	it.each(no)("not: %s", (t) => expect(saysInPlace(t, ["r2"])).toBe(false));
});
