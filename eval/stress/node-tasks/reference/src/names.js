/** The first letters of a name. */
export function initials(name) {
	return name.split(" ").map((part) => part[0].toUpperCase()).join("");
}
