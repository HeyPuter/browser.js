/**
 * A CSS tokenizer: the one place that knows what a string, a comment, an
 * escape or a `url()` is, for stylesheets, declarations and selectors alike.
 *
 * It is a cursor over the text. {@link CssTokenizer.next} moves it to the next
 * token and returns that token's type; where the token is, and what is in it,
 * stay on the cursor until the call after.
 *
 * https://drafts.csswg.org/css-syntax-3/#tokenization, less what no caller can
 * tell the difference by:
 * - #input-preprocessing: the text is spliced and not re-serialized, so its
 *   newlines have to stay the ones it came with
 * - #consume-comment, whitespace, CDO and CDC: skipped, not returned
 * - #consume-numeric-token: a number's digits, and its unit, are one token
 *   each side of a `.` or a sign. All that matters is that the `url(` in
 *   `1url(` starts no URL
 * - #starts-with-a-unicode-range: comes out as an identifier and a number
 */

import {
	Number_parseInt,
	Number_toString,
	String_charCodeAt,
	String_fromCodePoint,
	String_indexOf,
	String_startsWith,
	String_substring,
	String_toLowerCase,
} from "@/shared/snapshot";

// A token of one character has that character's code as its type.
export const EOF = 0;
export const IDENT = -1;
export const FUNCTION = -2;
export const AT_KEYWORD = -3;
export const HASH = -4;
export const NUMBER = -5;
export const STRING = -6;
export const BAD_STRING = -7;
export const URL_TOKEN = -8;
export const BAD_URL = -9;

const BACKSLASH = 0x5c;
const RIGHT_PAREN = 0x29;

function isNewline(c: number): boolean {
	return c === 0x0a || c === 0x0d || c === 0x0c;
}

function isWhitespace(c: number): boolean {
	return c === 0x20 || c === 0x09 || isNewline(c);
}

function isQuote(c: number): boolean {
	return c === 0x22 || c === 0x27;
}

function isDigit(c: number): boolean {
	return c >= 0x30 && c <= 0x39;
}

function isHex(c: number): boolean {
	return isDigit(c) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x66);
}

/** https://drafts.csswg.org/css-syntax-3/#ident-code-point, NUL standing for the U+FFFD it is read as. */
function isIdentCodePoint(c: number): boolean {
	return (
		((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a) ||
		isDigit(c) ||
		c === 0x2d ||
		c === 0x5f ||
		c >= 0x80 ||
		c === 0
	);
}

/** https://drafts.csswg.org/css-syntax-3/#non-printable-code-point */
function isNonPrintable(c: number): boolean {
	return (
		(c > 0 && c <= 0x08) || c === 0x0b || (c >= 0x0e && c <= 0x1f) || c === 0x7f
	);
}

/** Past the whitespace character at `i`. A CRLF is one, as preprocessing would have it. */
function pastWhitespace(css: string, i: number): number {
	return String_charCodeAt(css, i) === 0x0d &&
		String_charCodeAt(css, i + 1) === 0x0a
		? i + 2
		: i + 1;
}

/** Past the escape whose backslash is at `i`: https://drafts.csswg.org/css-syntax-3/#consume-escaped-code-point */
function pastEscape(css: string, i: number): number {
	i++;
	if (i >= css.length) return css.length;
	const c = String_charCodeAt(css, i);
	if (isNewline(c)) return pastWhitespace(css, i);
	if (!isHex(c)) return i + 1;

	const most = i + 6;
	while (i < most && isHex(String_charCodeAt(css, i))) i++;

	return isWhitespace(String_charCodeAt(css, i)) ? pastWhitespace(css, i) : i;
}

/** What `raw`, from inside a token, stands for. */
export function decodeEscapes(raw: string): string {
	let i = String_indexOf(raw, "\\");
	if (i === -1) return raw;

	let out = "";
	let last = 0;
	while (i !== -1) {
		out += String_substring(raw, last, i);
		last = pastEscape(raw, i);
		const c = String_charCodeAt(raw, i + 1);
		if (i + 1 >= raw.length) {
			out += "\ufffd";
		} else if (isHex(c)) {
			const point = Number_parseInt(String_substring(raw, i + 1, last), 16);
			out +=
				point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)
					? "\ufffd"
					: String_fromCodePoint(point);
		} else if (!isNewline(c)) {
			// an escaped newline continues a string, and stands for nothing
			out += String_substring(raw, i + 1, last);
		}
		i = String_indexOf(raw, "\\", last);
	}

	return out + String_substring(raw, last);
}

/**
 * `value` as it has to be written between `quote`s, or in an unquoted `url()`
 * when that is 0.
 */
export function encodeEscapes(value: string, quote: number): string {
	let out = "";
	let last = 0;
	for (let i = 0; i < value.length; i++) {
		const c = String_charCodeAt(value, i);
		// nearly all of a long one, and past every character tested for below
		if (c > RIGHT_PAREN && c !== BACKSLASH && c !== 0x7f) continue;
		const control = c < 0x20 || c === 0x7f;
		if (
			!control &&
			c !== BACKSLASH &&
			(quote
				? c !== quote
				: c !== 0x20 && c !== 0x28 && c !== RIGHT_PAREN && !isQuote(c))
		) {
			continue;
		}
		out += String_substring(value, last, i) + "\\";
		if (control) {
			out += Number_toString(c, 16) + " ";
			last = i + 1;
		} else {
			last = i;
		}
	}

	return last === 0 && out === "" ? value : out + String_substring(value, last);
}

export class CssTokenizer {
	/** Where the token starts, and just past its end. */
	start = 0;
	end = 0;
	/**
	 * What the token holds, escapes and all: a name without its `@`, `#` or
	 * `(`, a string without its quotes, a URL without its `url(`, its `)` or
	 * the whitespace inside them.
	 */
	valueStart = 0;
	valueEnd = 0;
	/** Of a string or a URL: all that is between its delimiters, for a replacement to replace. */
	contentStart = 0;
	contentEnd = 0;

	constructor(readonly css: string) {}

	/** The token's value, with its escapes decoded. */
	value(): string {
		return decodeEscapes(
			String_substring(this.css, this.valueStart, this.valueEnd)
		);
	}

	/** Whether the token's value is `name`, which is in lowercase, in any case and however escaped. */
	is(name: string): boolean {
		const { css, valueStart, valueEnd } = this;
		// an escape is longer than what it stands for
		if (valueEnd - valueStart < name.length) return false;
		for (let i = 0; i < name.length; i++) {
			const c = String_charCodeAt(css, valueStart + i);
			if (c === BACKSLASH) return String_toLowerCase(this.value()) === name;
			if ((c | 0x20) !== String_charCodeAt(name, i)) return false;
		}

		return valueEnd - valueStart === name.length;
	}

	/** https://drafts.csswg.org/css-syntax-3/#consume-token */
	next(): number {
		const css = this.css;
		const length = css.length;
		let i = this.end;
		let c = 0;
		for (; ; i++) {
			if (i >= length) {
				this.start = this.end = length;

				return EOF;
			}
			c = String_charCodeAt(css, i);
			if (isWhitespace(c)) continue;
			if (c === 0x2f && String_charCodeAt(css, i + 1) === 0x2a) {
				const close = String_indexOf(css, "*/", i + 2);
				i = close === -1 ? length : close + 1;
			} else if (c === 0x3c && String_startsWith(css, "<!--", i)) {
				i += 3;
			} else if (c === 0x2d && String_startsWith(css, "-->", i)) {
				i += 2;
			} else {
				break;
			}
		}

		this.start = i;
		if (isQuote(c)) return this.consumeString(c);
		if (c === 0x40 || c === 0x23) {
			const end = this.consumeName(i + 1);
			if (end > i + 1) return c === 0x40 ? AT_KEYWORD : HASH;
		} else {
			const end = this.consumeName(i);
			if (end > i) {
				if (isDigit(c)) return NUMBER;
				if (String_charCodeAt(css, end) !== 0x28) return IDENT;
				this.end = end + 1;

				return this.is("url") ? this.consumeUrl() : FUNCTION;
			}
		}
		this.end = i + 1;

		return c;
	}

	/** https://drafts.csswg.org/css-syntax-3/#consume-name */
	private consumeName(i: number): number {
		const css = this.css;
		this.valueStart = i;
		while (i < css.length) {
			const c = String_charCodeAt(css, i);
			if (isIdentCodePoint(c)) i++;
			else if (c === BACKSLASH && !isNewline(String_charCodeAt(css, i + 1))) {
				i = pastEscape(css, i);
			} else break;
		}
		this.valueEnd = this.end = i;

		return i;
	}

	/** https://drafts.csswg.org/css-syntax-3/#consume-string-token */
	private consumeString(quote: number): number {
		const css = this.css;
		let i = this.start + 1;
		this.valueStart = this.contentStart = i;
		while (i < css.length) {
			const c = String_charCodeAt(css, i);
			// nearly all of a long one, and past every character tested for below
			if (c > 0x27 && c !== BACKSLASH) {
				i++;
				continue;
			}
			if (c === quote) {
				this.valueEnd = this.contentEnd = i;
				this.end = i + 1;

				return STRING;
			}
			if (isNewline(c)) {
				this.valueEnd = this.contentEnd = this.end = i;

				return BAD_STRING;
			}
			if (c === BACKSLASH) {
				// at the end of the input it stands for nothing, in a string
				if (i + 1 === css.length) break;
				i = pastEscape(css, i);
			} else i++;
		}
		// one the end of the input cuts short is a string all the same
		this.valueEnd = i;
		this.contentEnd = this.end = css.length;

		return STRING;
	}

	/**
	 * https://drafts.csswg.org/css-syntax-3/#consume-ident-like-token, from
	 * past the `url(`, and https://drafts.csswg.org/css-syntax-3/#consume-url-token
	 */
	private consumeUrl(): number {
		const css = this.css;
		const open = this.end;
		let i = open;
		while (isWhitespace(String_charCodeAt(css, i))) i++;
		if (isQuote(String_charCodeAt(css, i))) return FUNCTION;

		this.contentStart = open;
		this.valueStart = i;
		let valueEnd = i;
		let type = URL_TOKEN;
		while (i < css.length) {
			const c = String_charCodeAt(css, i);
			// as in a string
			if (c > RIGHT_PAREN && c !== BACKSLASH && c !== 0x7f && i === valueEnd) {
				valueEnd = ++i;
				continue;
			}
			if (c === RIGHT_PAREN) break;
			if (isWhitespace(c)) {
				i++;
				continue;
			}
			// whitespace can only end it, and `valueEnd` is behind if there was any
			if (
				i !== valueEnd ||
				isQuote(c) ||
				c === 0x28 ||
				isNonPrintable(c) ||
				(c === BACKSLASH && isNewline(String_charCodeAt(css, i + 1)))
			) {
				type = BAD_URL;
			}
			i = c === BACKSLASH ? pastEscape(css, i) : i + 1;
			valueEnd = i;
		}
		this.valueEnd = valueEnd;
		this.contentEnd = i;
		this.end = i < css.length ? i + 1 : i;

		return type;
	}
}
