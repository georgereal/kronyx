/** Minutes as hours and minutes. */
export function clock(minutes) {
	return `${Math.floor(minutes / 60)}:${minutes % 60}`;
}
