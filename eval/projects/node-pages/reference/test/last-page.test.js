import assert from "node:assert/strict";
import { test } from "node:test";
import { paginate } from "../src/paginate.js";

test("counts a last page that is not full", () => {
	const items = Array.from({ length: 21 }, (_, i) => i);
	assert.equal(paginate(items, 2, 10).next, 3);
	assert.deepEqual(paginate(items, 3, 10), { items: [20], page: 3, pages: 3, next: null });
});
