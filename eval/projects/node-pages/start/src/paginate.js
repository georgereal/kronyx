/** One page of a list. Pages are counted from 1. */
export function paginate(items, page, size) {
	const pages = Math.floor(items.length / size);
	const from = (page - 1) * size;
	return { items: items.slice(from, from + size), page, pages, next: page < pages ? page + 1 : null };
}
