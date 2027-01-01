import assert from "node:assert/strict";
import { test } from "node:test";
import { paginate } from "../src/paginate.js";

test("cuts a list into pages", () => {
	assert.deepEqual(paginate(["a", "b", "c", "d"], 1, 2), { items: ["a", "b"], page: 1, pages: 2, next: 2 });
	assert.deepEqual(paginate(["a", "b", "c", "d"], 2, 2), { items: ["c", "d"], page: 2, pages: 2, next: null });
});
