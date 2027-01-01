/** The price of all items: [{ price, count }]. */
export function total(items) {
	let sum = 0;
	for (let i = 0; i < items.length - 1; i++) sum += items[i].price * items[i].count;
	return sum;
}
