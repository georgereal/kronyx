/** Platform facts the shell tool adds to a result when the output proves the model assumed another
 *  platform. Solar adv-v1 T34/T40/T41/T43: four GNU-style `sed -i 's/…/'` calls on macOS, each failing
 *  with "bad flag in substitute command" and nothing telling the model why. */

/** BSD sed (macOS) reports script errors as `sed: 1: "<script>": …`; GNU sed says `sed: -e expression #1, …`. */
const BSD_SED_ERROR = /^sed: \d+: "/m;
/** `sed … -i` followed by an argument that is not an explicit suffix (`''`, `""`, or glued like `-i.bak`). */
const IN_PLACE_WITHOUT_SUFFIX = /\bsed\b[^|;&\n]*?\s-i\s+(?!''|"")\S/;

export function bsdSedInPlaceHint(command: string, output: string): string | undefined {
	if (!BSD_SED_ERROR.test(output) || !IN_PLACE_WITHOUT_SUFFIX.test(command)) return undefined;
	return "(This shell uses macOS (BSD) sed: `-i` takes the next argument as a backup-file suffix, so your script was read as the suffix and the file name as the script. Nothing was changed. Write `sed -i '' 's/old/new/g' file`, or make the change with edit_file.)";
}
