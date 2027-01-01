import assert from "node:assert/strict";
import { test } from "node:test";
import { low } from "../src/stock.js";

test("names what is below the limit, in order", () => {
	assert.deepEqual(low([{ name: "nut", count: 5 }, { name: "washer", count: 2 }, { name: "bolt", count: 3 }], 5), ["bolt", "washer"]);
});
