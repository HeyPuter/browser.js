// Kept apart from html.ts, with relative imports only, so it can be tested on
// its own: see tests/fragmentscan.spec.ts.
import {
	String_charCodeAt,
	String_substring,
	String_toLowerCase,
} from "../snapshot";

/** JS's `\s` */
function isSpace(c: number): boolean {
	return (
		(c >= 9 && c <= 13) ||
		c === 32 ||
		c === 0xa0 ||
		c === 0x1680 ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000 ||
		c === 0xfeff
	);
}
// what an attribute name can start after, and what it can end before
const isNameStart = (c: number) =>
	isSpace(c) || c === 0x2f /* / */ || c === 0x22 /* " */ || c === 0x27; /* ' */
const isNameEnd = (c: number) =>
	isSpace(c) || c === 0x2f /* / */ || c === 0x3e /* > */ || c === 0x3d; /* = */

/** `<name` at `at`, in any case, followed by whitespace, `/`, `>` or the end */
function tagAt(html: string, at: number, name: string): boolean {
	const end = at + 1 + name.length;
	if (end > html.length) return false;
	if (String_toLowerCase(String_substring(html, at + 1, end)) !== name)
		return false;
	if (end === html.length) return true;
	const c = String_charCodeAt(html, end);
	return isSpace(c) || c === 0x2f || c === 0x3e;
}

/**
 * Whether `html` holds an attribute named in `names` (lowercase keys, the
 * longest `max` long), or a `<script` or `<style` tag. An attribute name starts
 * at the beginning or after whitespace, `/` or a quote, and runs to the first
 * whitespace, `/`, `>`, `=` or the end; any case.
 *
 * A hand scan, not a RegExp: a successful match sets the legacy
 * `RegExp.input`/`$1`/`lastMatch`, which the page can read.
 */
export function scanFragment(
	html: string,
	names: Record<string, true>,
	max: number
): boolean {
	const length = html.length;
	let prev = -1;
	for (let i = 0; i < length; i++) {
		const c = String_charCodeAt(html, i);
		if (
			c === 0x3c /* < */ &&
			(tagAt(html, i, "script") || tagAt(html, i, "style"))
		)
			return true;

		if (i === 0 || isNameStart(prev)) {
			let j = i;
			while (
				j < length &&
				j - i <= max &&
				!isNameEnd(String_charCodeAt(html, j))
			)
				j++;
			if (
				j > i &&
				j - i <= max &&
				names[String_toLowerCase(String_substring(html, i, j))]
			)
				return true;
		}
		prev = c;
	}

	return false;
}
