import {
	URLMeta,
	isFragmentOnly,
	rewriteUrl,
	unrewriteUrl,
} from "@rewriters/url";
import { ScramjetContext } from "@/shared";
import { MIRROR_PREFIX } from "@/shared/attributeNames";
import {
	AT_KEYWORD,
	BAD_STRING,
	CssTokenizer,
	EOF,
	FUNCTION,
	IDENT,
	STRING,
	URL_TOKEN,
	encodeEscapes,
} from "@/shared/csstokenizer";
import {
	rewriteAttributeSelectors,
	unrewriteAttributeSelectors,
} from "@/shared/selectors";
import {
	RegExp_exec,
	String,
	String_charCodeAt,
	String_indexOf,
	String_startsWith,
	String_substring,
	String_trim,
} from "@/shared/snapshot";

const LEFT_PAREN = 0x28;
const RIGHT_PAREN = 0x29;
const SEMICOLON = 0x3b;
const LEFT_BRACKET = 0x5b;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;

// What a statement turned out to be, by how it starts.
/** A qualified rule, or a declaration: which one, only its end tells. */
const RULE = 0;
const IMPORT = 1;
const NAMESPACE = 2;
const SCOPE = 3;
/**
 * Any other at-rule, or a custom property: no selector to rewrite before its
 * `{`. `[content]` there is a grid line name, as in
 * `@supports (grid-template-columns: [content] 1fr)`, and a selector in
 * `@supports selector()` is only parsed. `--x[href]` could be a selector, but
 * with a `:not()` in place of the brackets it would be a custom property.
 */
const OTHER = 4;

// What the token before this one was, where that matters.
const NOTHING = 0;
const STATEMENT_START = 1;
const IMPORT_KEYWORD = 2;

/**
 * Report every URL in `css` that can be loaded, as the string or URL token
 * that holds it - a bad URL is dropped with its declaration - and, when
 * `onSelector` is given, every selector that has an attribute selector in it.
 * Only text that can hold a rule has selectors, or statements at all: in a
 * property's value `@import` is just a word.
 */
function scanCss(
	css: string,
	onUrl: (token: CssTokenizer, type: number) => void,
	onSelector?: (start: number, end: number) => void
): void {
	const token = new CssTokenizer(css);
	let statement = 0;
	let kind = RULE;
	let hasBracket = false;
	let previous = onSelector ? STATEMENT_START : NOTHING;
	// a bit for each open parenthesis, the innermost the lowest: whether a
	// string in it is a URL
	let holdsUrls = 0;

	for (let type = token.next(); type !== EOF; type = token.next()) {
		const before = previous;
		previous = NOTHING;
		switch (type) {
			case AT_KEYWORD:
				if (before !== STATEMENT_START) break;
				if (token.is("import")) {
					kind = IMPORT;
					previous = IMPORT_KEYWORD;
				} else if (token.is("namespace")) kind = NAMESPACE;
				else if (token.is("scope")) kind = SCOPE;
				else kind = OTHER;
				break;
			case IDENT:
				if (
					before === STATEMENT_START &&
					String_startsWith(css, "--", token.start)
				) {
					kind = OTHER;
				}
				break;
			case BAD_STRING:
				// nothing it is in is valid, and the quote that was to close it
				// opens another
				holdsUrls = 0;
				break;
			case STRING:
				if (before === IMPORT_KEYWORD || holdsUrls & 1) onUrl(token, type);
				break;
			case URL_TOKEN:
				// a namespace is a name, and is never loaded
				if (kind !== NAMESPACE) onUrl(token, type);
				break;
			case FUNCTION:
				// https://drafts.csswg.org/css-images-4/#image-set-notation - a
				// string in it is a URL, in a `var()`'s fallback too, all but the
				// MIME type in `type()`
				holdsUrls <<= 1;
				if (
					token.is("url") ||
					token.is("image-set") ||
					token.is("-webkit-image-set")
				) {
					if (kind !== NAMESPACE) holdsUrls |= 1;
				} else if (holdsUrls & 2 && !token.is("type")) holdsUrls |= 1;
				break;
			case LEFT_PAREN:
				holdsUrls = (holdsUrls << 1) | (holdsUrls & 1);
				break;
			case RIGHT_PAREN:
				holdsUrls >>>= 1;
				break;
			case LEFT_BRACKET:
				hasBracket = true;
				break;
			case LEFT_BRACE:
			case RIGHT_BRACE:
			case SEMICOLON:
				if (!onSelector) break;
				if (
					type === LEFT_BRACE &&
					hasBracket &&
					(kind === RULE || kind === SCOPE)
				) {
					onSelector(statement, token.start);
				}
				statement = token.end;
				kind = RULE;
				hasBracket = false;
				holdsUrls = 0;
				previous = STATEMENT_START;
		}
	}
}

/**
 * `css` with its URLs, and its selectors if `convertSelector` is given,
 * converted. The rest of the text is left exactly as it was.
 */
function convertCss(
	css: string,
	convertUrl: (url: string) => string,
	convertSelector?: (selector: string) => string | null
): string {
	let out = "";
	let last = 0;
	const replace = (start: number, end: number, text: string) => {
		out += String_substring(css, last, start) + text;
		last = end;
	};

	scanCss(
		css,
		(token, type) => {
			const value = token.value();
			// https://drafts.csswg.org/css-values-4/#local-urls - a URL whose
			// first character is `#` is a reference to an element in the
			// document that uses the style (an SVG gradient, clip path, mask,
			// filter or marker). It is never resolved against a base, so a
			// rewritten one is an external resource that never renders
			if (isFragmentOnly(value)) return;
			const url = String_trim(value);
			if (url === "") return;
			const converted = convertUrl(url);
			if (converted === url) return;

			const quote = type === STRING ? String_charCodeAt(css, token.start) : 0;
			replace(
				token.contentStart,
				token.contentEnd,
				encodeEscapes(converted, quote)
			);
		},
		convertSelector &&
			((start, end) => {
				// a URL was replaced in it, so it is no selector: a selector only
				// has one in a string
				if (start < last) return;
				const selector = String_substring(css, start, end);
				const converted = convertSelector(selector);
				if (converted !== null && converted !== selector) {
					replace(start, end, converted);
				}
			})
	);

	return last === 0 ? css : out + String_substring(css, last);
}

/**
 * Rewrite a stylesheet, or any part of one that can hold a whole rule: its
 * URLs, and its attribute selectors, which have to match what the page wrote
 * and not what the document holds. For a declaration or a value, see
 * {@link rewriteCssValue}.
 */
export function rewriteCss(
	css: string,
	context: ScramjetContext,
	meta: URLMeta
) {
	css = String(css);
	if (String_indexOf(css, "[") === -1 && !needsScan(css)) return css;

	return convertCss(
		css,
		(url) => rewriteUrl(url, context, meta),
		rewriteAttributeSelectors
	);
}

/** What the page wrote, from {@link rewriteCss}'s output or CSSOM's serialization of it. */
export function unrewriteCss(css: string, context: ScramjetContext) {
	css = String(css);
	if (
		String_indexOf(css, context.prefix.href) === -1 &&
		String_indexOf(css, MIRROR_PREFIX) === -1
	) {
		return css;
	}

	return convertCss(
		css,
		(url) => unrewriteUrl(url, context),
		unrewriteAttributeSelectors
	);
}

/**
 * Rewrite the URLs in a property's value or a list of declarations. Neither
 * holds a selector, and an animation writes one every frame, so nothing here
 * looks for any.
 */
export function rewriteCssValue(
	css: string,
	context: ScramjetContext,
	meta: URLMeta
) {
	css = String(css);
	if (!needsScan(css)) return css;

	return convertCss(css, (url) => rewriteUrl(url, context, meta));
}

/** The inverse of {@link rewriteCssValue}. */
export function unrewriteCssValue(css: string, context: ScramjetContext) {
	css = String(css);
	// every URL of ours starts with the prefix, and nothing else is changed back
	if (!needsScan(css) || String_indexOf(css, context.prefix.href) === -1) {
		return css;
	}

	return convertCss(css, (url) => unrewriteUrl(url, context));
}

/**
 * Whether `css` has what a URL takes: it is in a `url(` or a string, and any
 * other way to spell those has a backslash. Most of what goes through here -
 * an animation's `transform`, a `--var` - has none of them, and this costs far
 * less than tokenizing it.
 */
const urlNeeds = /["'\\]|url\(/i;

function needsScan(css: string): boolean {
	return RegExp_exec(urlNeeds, css) !== null;
}

/** Whether {@link rewriteCssValue} would find a URL in `css`. */
export function cssMayHoldUrl(css: string): boolean {
	if (!needsScan(css)) return false;
	let found = false;
	scanCss(css, () => {
		found = true;
	});

	return found;
}
