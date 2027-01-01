/** The names of the items with fewer than `limit` left, in alphabetical order. */
export function low(items, limit) {
	return items.filter((i) => i.count < limit).map((i) => i.name).sort();
}
