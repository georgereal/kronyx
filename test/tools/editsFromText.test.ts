import { describe, expect, it } from "vitest";
import { editsFromText } from "../../src/tools/callForm";

const FILE = `class A {
    void p() {
        System.out.printf("%s\\n", "x");
        String[] c = l.split("\\\\s+");
    }
}
`;
describe("edits sent as text with quotes that were not escaped (nemotron adv-focus-r39)", () => {
	it("are read by the names of the fields", () => {
		expect(editsFromText(`[{"old_text": "        System.out.printf("%s\\n", "x");", "new_text": "        System.out.printf("%d\\n", 1);"}]`, FILE))
			.toEqual([{ old_text: `        System.out.printf("%s\\n", "x");`, new_text: `        System.out.printf("%d\\n", 1);` }]);
	});
	it("several edits, each with lines of their own", () => {
		const read = editsFromText(`[{"old_text": "class A {\\n    void p() {", "new_text": "class A {\\n    void q() {"}, {"old_text": "String[] c", "new_text": "String[] d = {"a"}; //"}]`, FILE)!;
		expect(read).toHaveLength(2);
		expect(read[0]).toEqual({ old_text: "class A {\n    void p() {", new_text: "class A {\n    void q() {" });
		expect(read[1]!.new_text).toBe(`String[] d = {"a"}; //`);
	});
	it("a text that was cut off is not guessed at", () => {
		expect(editsFromText(`[{"old_text": "class A {", "new_text": "class A {\\n    int a = `, FILE)).toBeUndefined();
	});
});
