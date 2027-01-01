/** Small correct libraries in JavaScript and Python with their tests, and faults put into them one at a time (eval/libFaults.ts).
 *  Do not tune the harness to these: add new ones and report their first score. */
export interface Library { id: string; file: string; source: string; test: string; tests: string; /** Text of the source, and what stands there instead. */ faults: Array<[string, string]> }

const node = (id: string, source: string, tests: string, faults: Array<[string, string]>): Library => ({
	id, file: `src/${id}.js`, source, test: `test/${id}.test.js`, faults,
	tests: `import test from "node:test";\nimport assert from "node:assert/strict";\nimport * as m from "../src/${id}.js";\n\n${tests}`,
});
const python = (id: string, source: string, tests: string, faults: Array<[string, string]>): Library => ({
	id, file: `${id}.py`, source, test: `tests/test_${id}.py`, faults,
	tests: `import unittest\n\nimport ${id} as m\n\n\nclass T(unittest.TestCase):\n${tests}\n\nif __name__ == "__main__":\n    unittest.main()\n`,
});

export const LIBRARIES: Library[] = [
	node("cart", `/** Prices are in cents. */
export function lineTotal(line) {
	const gross = line.price * line.count;
	const off = line.count >= 10 ? gross * 0.1 : 0;
	return Math.round(gross - off);
}

export function total(lines, coupon) {
	let sum = 0;
	for (const line of lines) {
		sum += lineTotal(line);
	}
	if (coupon && sum >= coupon.from) {
		sum -= coupon.off;
	}
	return Math.max(0, sum);
}

export function receipt(lines) {
	return lines.filter((l) => l.count > 0).map((l) => \`\${l.name} x\${l.count}: \${(lineTotal(l) / 100).toFixed(2)}\`);
}
`, `test("ten of one kind are cheaper", () => {
	assert.equal(m.lineTotal({ price: 105, count: 10 }), 945);
	assert.equal(m.lineTotal({ price: 105, count: 9 }), 945);
});
test("a coupon counts from its amount on", () => {
	assert.equal(m.total([{ price: 500, count: 2 }], { from: 1000, off: 200 }), 800);
	assert.equal(m.total([{ price: 499, count: 2 }], { from: 1000, off: 200 }), 998);
});
test("a receipt leaves out what nobody bought", () => {
	assert.deepEqual(m.receipt([{ name: "tea", price: 250, count: 2 }, { name: "jam", price: 300, count: 0 }]), ["tea x2: 5.00"]);
});
`, [["line.count >= 10", "line.count > 10"], ["gross * 0.1", "gross * 0.01"], ["sum += lineTotal(line)", "sum = lineTotal(line) + 1"], ["sum >= coupon.from", "sum > coupon.from"], ["sum -= coupon.off", "sum - coupon.off"], ["l.count > 0", "l.count >= 0"], ["lineTotal(l) / 100", "lineTotal(l) / 10"], ["line.price * line.count", "line.price * line.amount"]]),
	node("duration", `const UNITS = { h: 3600, m: 60, s: 1 };

/** "1h 30m" to seconds. */
export function parse(text) {
	const parts = text.trim().split(/\\s+/);
	let seconds = 0;
	for (const part of parts) {
		const found = /^(\\d+)([hms])$/.exec(part);
		if (!found) throw new RangeError(\`not a duration: \${part}\`);
		seconds += Number(found[1]) * UNITS[found[2]];
	}
	return seconds;
}

export function format(seconds) {
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	const s = seconds % 60;
	const out = [];
	if (h) out.push(\`\${h}h\`);
	if (m) out.push(\`\${m}m\`);
	if (s || !out.length) out.push(\`\${s}s\`);
	return out.join(" ");
}
`, `test("reads a duration", () => {
	assert.equal(m.parse("1h 30m"), 5400);
	assert.equal(m.parse(" 2m  5s "), 125);
});
test("refuses what is none", () => {
	assert.throws(() => m.parse("5 apples"), RangeError);
});
test("writes a duration", () => {
	assert.equal(m.format(5400), "1h 30m");
	assert.equal(m.format(0), "0s");
	assert.equal(m.format(3661), "1h 1m 1s");
});
`, [["m: 60", "m: 6"], ["let seconds = 0;", "let seconds = 1;"], ["UNITS[found[2]]", "UNITS[found[3]]"], ["if (!found) throw", "if (found === undefined) throw"], ["(seconds % 3600) / 60", "seconds / 60"], ["s || !out.length", "s"], ["seconds % 60;", "seconds / 60;"], ["return seconds;", "seconds;"]]),
	node("tags", `export async function load(ids, fetchOne) {
	const found = await Promise.all(ids.map((id) => fetchOne(id)));
	return found.filter((x) => x !== undefined);
}

export function group(items) {
	const out = new Map();
	for (const item of items) {
		for (const tag of item.tags ?? []) {
			const key = tag.toLowerCase();
			if (!out.has(key)) out.set(key, []);
			out.get(key).push(item.name);
		}
	}
	return Object.fromEntries([...out].sort(([a], [b]) => a.localeCompare(b)));
}

export async function byTag(ids, fetchOne) {
	const items = await load(ids, fetchOne);
	return group(items);
}
`, `const store = { 1: { name: "a", tags: ["Red", "big"] }, 2: { name: "b", tags: ["red"] }, 3: { name: "c" } };
const fetchOne = async (id) => store[id];

test("loads what exists", async () => {
	assert.deepEqual(await m.load([1, 9], fetchOne), [store[1]]);
});
test("groups by tag, in order, whatever the case", () => {
	const out = m.group([store[1], store[2], store[3]]);
	assert.deepEqual(out, { big: ["a"], red: ["a", "b"] });
	assert.deepEqual(Object.keys(out), ["big", "red"]);
});
test("does both", async () => {
	assert.deepEqual(await m.byTag([2, 9], fetchOne), { red: ["b"] });
});
`, [["await Promise.all(ids", "Promise.all(ids"], ["x !== undefined", "x === undefined"], ["item.tags ?? []", "item.tags"], ["tag.toLowerCase()", "tag"], [".push(item.name)", ".push(item)"], ["await load(ids", "load(ids"], ["a.localeCompare(b)", "b.localeCompare(a)"], ["if (!out.has(key)) out", "out"]]),
	python("spans", `"""Spans of time as (start, end) in minutes."""


def merge(spans):
    out = []
    for start, end in sorted(spans):
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


def free(spans, day):
    at, close = day
    gaps = []
    for start, end in merge(spans):
        if start > at:
            gaps.append((at, start))
        at = max(at, end)
    if at < close:
        gaps.append((at, close))
    return gaps


def longest(spans):
    return max(spans, key=lambda s: s[1] - s[0], default=None)
`, `    def test_merge(self):
        self.assertEqual(m.merge([(5, 8), (1, 3), (3, 4)]), [(1, 4), (5, 8)])
        self.assertEqual(m.merge([(1, 9), (2, 3)]), [(1, 9)])

    def test_free(self):
        self.assertEqual(m.free([(60, 90), (90, 120)], (0, 240)), [(0, 60), (120, 240)])
        self.assertEqual(m.free([(0, 240)], (0, 240)), [])

    def test_longest(self):
        self.assertEqual(m.longest([(1, 2), (5, 9)]), (5, 9))
        self.assertIsNone(m.longest([]))
`, [["start <= out", "start < out"], ["sorted(spans)", "spans"], ["max(out[-1][1], end)", "end"], ["start > at", "start >= at"], ["at = max(at, end)", "at = max(at, start)"], ["at < close", "at <= close"], ["s[1] - s[0]", "s[0] - s[1]"], [", default=None", ""]]),
	python("names", `import re


def initials(name):
    parts = re.split(r"[\\s-]+", name.strip())
    return "".join(p[0].upper() for p in parts if p)


def shorten(text, width):
    if len(text) <= width:
        return text
    cut = text[:width - 1]
    space = cut.rfind(" ")
    if space > 0:
        cut = cut[:space]
    return cut + "…"


def unique(names):
    seen = {}
    out = []
    for name in names:
        count = seen.get(name, 0)
        seen[name] = count + 1
        out.append(name if count == 0 else f"{name} ({count + 1})")
    return out
`, `    def test_initials(self):
        self.assertEqual(m.initials(" mary-ann  smith "), "MAS")

    def test_shorten(self):
        self.assertEqual(m.shorten("short", 5), "short")
        self.assertEqual(m.shorten("a longer text", 10), "a longer…")
        self.assertEqual(m.shorten("unbroken", 5), "unbr…")

    def test_unique(self):
        self.assertEqual(m.unique(["a", "b", "a", "a"]), ["a", "b", "a (2)", "a (3)"])
`, [["[\\s-]+", "\\s+"], ["for p in parts if p", "for p in parts[1:] if p"], ["p[0].upper()", "p[0]"], ["len(text) <= width", "len(text) < width"], ["text[:width - 1]", "text[:width]"], ["space > 0", "space > 20"], ["count = seen.get(name, 0)", "count = seen[name]"], ["seen[name] = count + 1", "seen[name] = count"], ["return out\n", "out\n"]]),
	python("stock", `from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP


class Unknown(KeyError):
    pass


class Stock:
    def __init__(self):
        self.items = defaultdict(int)
        self.prices = {}

    def add(self, name, count, price):
        if count < 1:
            raise ValueError("count must be at least 1")
        self.items[name] += count
        self.prices[name] = Decimal(price)

    def take(self, name, count):
        if name not in self.items:
            raise Unknown(name)
        taken = min(count, self.items[name])
        self.items[name] -= taken
        return taken

    def value(self):
        total = sum(self.prices[n] * c for n, c in self.items.items())
        return Decimal(total).quantize(Decimal("0.01"), ROUND_HALF_UP)
`, `    def setUp(self):
        self.stock = m.Stock()
        self.stock.add("nut", 3, "0.115")

    def test_add(self):
        self.stock.add("nut", 1, "0.115")
        self.assertEqual(self.stock.items["nut"], 4)
        with self.assertRaises(ValueError):
            self.stock.add("nut", 0, "1")

    def test_take(self):
        self.assertEqual(self.stock.take("nut", 5), 3)
        self.assertEqual(self.stock.items["nut"], 0)
        with self.assertRaises(m.Unknown):
            self.stock.take("bolt", 1)

    def test_value(self):
        self.assertEqual(str(self.stock.value()), "0.35")
`, [["count < 1", "count < 0"], ["self.items[name] += count", "self.items[name] = count"], ["Decimal(price)", "price"], ["if name not in self.items", "if name in self.prices and False"], ["min(count, self.items[name])", "max(count, self.items[name])"], ["-= taken", "-= count"], ["ROUND_HALF_UP)\n", "\"ROUND_DOWN\")\n"], ["return taken", "return self.items[name]"]]),
];

/** Written after the harness could follow a test (2026-12-30): the first score of these is the one that counts. */
export const SECOND: Library[] = [
	node("lru", `export class Lru {
	#max;
	#items = new Map();
	constructor(max) {
		this.#max = max;
	}
	get(key) {
		if (!this.#items.has(key)) return undefined;
		const value = this.#items.get(key);
		this.#items.delete(key);
		this.#items.set(key, value);
		return value;
	}
	set(key, value) {
		this.#items.delete(key);
		this.#items.set(key, value);
		if (this.#items.size > this.#max) {
			const [oldest] = this.#items.keys();
			this.#items.delete(oldest);
		}
		return this;
	}
	get keys() {
		return [...this.#items.keys()];
	}
}
`, `test("forgets what was used longest ago", () => {
	const c = new m.Lru(2);
	c.set("a", 1).set("b", 2);
	c.get("a");
	c.set("c", 3);
	assert.deepEqual(c.keys, ["a", "c"]);
});
test("a value that is falsy counts", () => {
	const c = new m.Lru(1);
	c.set("n", 0);
	assert.equal(c.get("n"), 0);
	assert.equal(c.get("x"), undefined);
});
`, [["this.#items.delete(key);\n\t\tthis.#items.set(key, value);\n\t\treturn value;", "return value;"], ["size > this.#max", "size >= this.#max"], ["this.#items.delete(oldest)", "this.#items.delete(key)"], ["if (!this.#items.has(key))", "if (this.#items.has(key))"], ["return this;", "return value;"], ["[...this.#items.keys()]", "[...this.#items.values()]"]]),
	node("retry", `const wait = (ms) => new Promise((done) => setTimeout(done, ms));

export async function retry(job, { times = 3, pause = 1 } = {}) {
	let last;
	for (let n = 1; n <= times; n++) {
		try {
			return await job(n);
		} catch (error) {
			last = error;
			if (n < times) await wait(pause * 2 ** (n - 1));
		}
	}
	throw last;
}

export async function inTurn(jobs) {
	const out = [];
	for (const job of jobs) out.push(await job());
	return out;
}
`, `test("tries again until it works", async () => {
	const seen = [];
	const got = await m.retry(async (n) => { seen.push(n); if (n < 3) throw new Error("no " + n); return "ok"; });
	assert.equal(got, "ok");
	assert.deepEqual(seen, [1, 2, 3]);
});
test("gives the last error", async () => {
	await assert.rejects(m.retry(async (n) => { throw new Error("no " + n); }, { times: 2 }), /no 2/);
});
test("one after the other", async () => {
	const log = [];
	const job = (n, ms) => async () => { log.push("start " + n); await new Promise((d) => setTimeout(d, ms)); log.push("end " + n); return n; };
	assert.deepEqual(await m.inTurn([job(1, 5), job(2, 1)]), [1, 2]);
	assert.deepEqual(log, ["start 1", "end 1", "start 2", "end 2"]);
});
`, [["n <= times", "n < times"], ["return await job(n)", "return job(n)"], ["last = error;", ""], ["throw last;", "return last;"], ["await job()", "job()"], ["let n = 1", "let n = 0"]]),
	node("table", `const width = (rows, i) => Math.max(...rows.map((r) => String(r[i] ?? "").length));

export function render(rows, align = []) {
	const cols = rows[0].map((_, i) => width(rows, i));
	return rows.map((r) => r.map((cell, i) => pad(cell, cols[i], align[i])).join(" | ").trimEnd()).join("\\n");
}

function pad(cell, size, how = "left") {
	const text = String(cell ?? "");
	return how === "right" ? text.padStart(size) : text.padEnd(size);
}

export const parse = (text) => text.split("\\n").map((l) => l.split("|").map((c) => c.trim()));
`, `test("lines columns up", () => {
	assert.equal(m.render([["name", "n"], ["ab", 10]], ["left", "right"]), "name |  n\\nab   | 10");
	assert.equal(m.render([["a", "b"], [null, 0]]), "a | b\\n  | 0");
});
test("reads it back", () => {
	assert.deepEqual(m.parse("name |  n\\nab   | 10"), [["name", "n"], ["ab", "10"]]);
});
`, [["Math.max", "Math.min"], ['String(cell ?? "")', 'String(cell || "")'], ['how === "right"', 'how == "end"'], ["cols[i], align[i]", "cols[0], align[i]"], ["c.trim()", "c"], ['.join(" | ")', '.join("|")']]),
	python("ledger", `"""Money moved between accounts."""
from dataclasses import dataclass, field


class NotEnough(Exception):
    pass


@dataclass
class Account:
    name: str
    balance: int = 0
    history: list = field(default_factory=list)

    def book(self, amount, note):
        if self.balance + amount < 0:
            raise NotEnough(f"{self.name} has {self.balance}")
        self.balance += amount
        self.history.append((note, amount))


def move(source, target, amount):
    if amount <= 0:
        raise ValueError("amount must be positive")
    source.book(-amount, f"to {target.name}")
    target.book(amount, f"from {source.name}")


def statement(account):
    total = 0
    for note, amount in account.history:
        total += amount
        yield f"{note}: {amount:+d} = {total}"
`, `    def setUp(self):
        self.a = m.Account("a")
        self.b = m.Account("b")
        self.a.book(100, "start")

    def test_move(self):
        m.move(self.a, self.b, 30)
        self.assertEqual((self.a.balance, self.b.balance), (70, 30))
        self.assertEqual(self.b.history, [("from a", 30)])

    def test_all_of_it(self):
        m.move(self.a, self.b, 100)
        self.assertEqual(self.a.balance, 0)
        with self.assertRaises(m.NotEnough):
            m.move(self.a, self.b, 1)

    def test_statement(self):
        m.move(self.a, self.b, 30)
        self.assertEqual(list(m.statement(self.a)), ["start: +100 = 100", "to b: -30 = 70"])`,
	[["< 0:", "<= 0:"], ["self.balance += amount", "self.balance -= amount"], ["source.book(-amount", "source.book(amount"], ["(note, amount))", "(amount, note))"], ['f"from {source.name}"', 'f"from {target.name}"'], ["total += amount", "total = amount"], ["amount:+d", "amount:d"]]),
	python("textstats", `"""Words of a text."""
import re
from collections import Counter

WORD = re.compile(r"[^\\W\\d_]+(?:'[^\\W\\d_]+)?")
SKIP = {"the", "a", "an", "and"}


def words(text):
    return [w.lower() for w in WORD.findall(text)]


def top(text, n=3):
    counts = Counter(w for w in words(text) if w not in SKIP)
    return sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:n]


def wrap(text, width):
    lines, line = [], ""
    for word in text.split():
        if line and len(line) + 1 + len(word) > width:
            lines.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()
    if line:
        lines.append(line)
    return lines
`, `    def test_words(self):
        self.assertEqual(m.words("Don't stop, Zoë! 3 times"), ["don't", "stop", "zoë", "times"])

    def test_top(self):
        self.assertEqual(m.top("the cat and the dog and a cat, a bird", 2), [("cat", 2), ("bird", 1)])

    def test_wrap(self):
        self.assertEqual(m.wrap("one two three four", 9), ["one two", "three", "four"])
        self.assertEqual(m.wrap("ab cd", 5), ["ab cd"])
        self.assertEqual(m.wrap("", 5), [])`,
	[["w.lower()", "w"], ["(-kv[1], kv[0])", "(kv[1], kv[0])"], ["if w not in SKIP", "if w in SKIP"], ["+ 1 + len(word) > width", "+ 1 + len(word) >= width"], ["            line = word", '            line = ""'], ["    if line:\n        lines.append(line)\n    return lines", "    return lines"], ['"a", "an", "and"}', '"an", "and"}'], ["[:n]", "[n:]"]]),
];
