import assert from "node:assert/strict";
import { low } from "./src/stock.js";
assert.deepEqual(low([{ name: "nut", count: 5 }, { name: "washer", count: 2 }, { name: "bolt", count: 3 }], 5), ["bolt", "washer"]);
assert.deepEqual(low([], 5), []);
