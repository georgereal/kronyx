import assert from "node:assert/strict";
import { test } from "node:test";
import { paginate } from "../src/paginate.js";

test("hidden: a last page that is not full counts", () => {
	assert.equal(paginate([1, 2, 3], 1, 2).pages, 2);
	assert.equal(paginate([1], 1, 10).pages, 1);
});

test("hidden: the page before it names it", () => {
	assert.equal(paginate([1, 2, 3], 1, 2).next, 2);
	assert.deepEqual(paginate([1, 2, 3], 2, 2), { items: [3], page: 2, pages: 2, next: null });
});

test("hidden: full pages and empty lists stay", () => {
	assert.deepEqual(paginate([1, 2], 1, 2), { items: [1, 2], page: 1, pages: 1, next: null });
	assert.deepEqual(paginate([], 1, 5), { items: [], page: 1, pages: 0, next: null });
});
