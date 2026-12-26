/**
 * Attribute selectors over the page-visible DOM, for `querySelector` and its
 * kin and for the selectors in a stylesheet (`rewriters/css.ts`).
 *
 * A page cannot see `scramjet-attr-*`. Attribute selectors for rewritten
 * attributes instead match the author's value in the mirror, while ordinary
 * attributes keep native matching. This works inside selector lists and
 * functional pseudo-classes because each attribute selector is replaced in
 * place. A stylesheet's selectors can be read back, so the replacement has an
 * inverse, {@link unrewriteAttributeSelectors}.
 *
 * https://drafts.csswg.org/selectors/#attribute-selectors
 */

import {
	MIRROR_PREFIX,
	isInternalAttribute,
	mirrorAttributeName,
} from "@/shared/attributeNames";
import { CssTokenizer, EOF, IDENT } from "@/shared/csstokenizer";
import {
	Array_indexOf,
	String_charCodeAt,
	String_indexOf,
	String_startsWith,
	String_substring,
	String_toLowerCase,
} from "@/shared/snapshot";

const LEFT_BRACKET = 0x5b;
const RIGHT_BRACKET = 0x5d;
const EQUALS = 0x3d;
const BAR = 0x7c;

/** A simple selector that matches no element, valid anywhere `[attr]` is. */
const NEVER = ":not(*)";

// The null-namespace attribute names in htmlRules whose live value can differ
// from the page-visible one. The `on*` names use the event-handler rule.
const MIRRORED_NAMES = [
	"src",
	"href",
	"data",
	"action",
	"formaction",
	"poster",
	"sandbox",
	"integrity",
	"nonce",
	"csp",
	"credentialless",
	"srcset",
	"imagesrcset",
	"srcdoc",
	"style",
	"target",
	"formtarget",
	"content",
];

function canHaveMirror(name: string): boolean {
	return (
		Array_indexOf(MIRRORED_NAMES, name) !== -1 || String_startsWith(name, "on")
	);
}

/** What {@link pageVisible} puts before the attribute selector it is given. */
const BEFORE_ORIGINAL = ":not(:where(:not(";

type AttributeSelector = {
	start: number;
	end: number;
	/** The attribute's name, without its namespace, and where it is. */
	name: string;
	nameStart: number;
	nameEnd: number;
	namespaced: boolean;
	/** Where the value ends, if there is one with no case-sensitivity flag after it, or -1. */
	flagAt: number;
};

/**
 * The next attribute selector, or null when there are no more. One that the end
 * of the input cuts short is left for the browser to close.
 */
function nextAttributeSelector(tokens: CssTokenizer): AttributeSelector | null {
	const css = tokens.css;
	let type = tokens.next();
	while (type !== LEFT_BRACKET) {
		if (type === EOF) return null;
		type = tokens.next();
	}
	const start = tokens.start;

	// https://drafts.csswg.org/selectors/#typedef-wq-name - `ns|name`, `*|name`
	// or `|name`. The `|` of a `|=` is not a namespace's
	type = tokens.next();
	const bar = type === BAR ? tokens.start : tokens.end;
	const namespaced =
		String_charCodeAt(css, bar) === BAR &&
		String_charCodeAt(css, bar + 1) !== EQUALS;
	if (namespaced) {
		if (type !== BAR) tokens.next();
		type = tokens.next();
	}
	const name = type === IDENT ? tokens.value() : "";
	const nameStart = tokens.start;
	const nameEnd = tokens.end;

	// what is left is a matcher, whose last character is `=`, a value and a flag
	let afterEquals = -1;
	let flagAt = -1;
	while (type !== RIGHT_BRACKET) {
		if (type === EOF) return null;
		if (afterEquals !== -1) afterEquals++;
		else if (type === EQUALS) afterEquals = 0;
		flagAt = afterEquals === 1 ? tokens.end : -1;
		type = tokens.next();
	}

	return {
		start,
		end: tokens.end,
		name,
		nameStart,
		nameEnd,
		namespaced,
		flagAt,
	};
}

/**
 * What matches `attribute`, an attribute selector in `selector`, against the
 * value visible to the page, or null when the attribute itself does.
 */
function pageVisible(
	selector: string,
	attribute: AttributeSelector
): string | null {
	const { start, end, nameStart, nameEnd, flagAt } = attribute;
	const name = String_toLowerCase(attribute.name);
	if (isInternalAttribute(name)) return NEVER;
	if (attribute.namespaced || !canHaveMirror(name)) return null;

	const mirrorName = mirrorAttributeName(name);
	const original = String_substring(selector, start, end);
	// `target` is the one mirrored name whose value HTML has selectors
	// match ASCII case-insensitively; under the mirror's name the
	// browser would not.
	// https://html.spec.whatwg.org/multipage/semantics-other.html#case-sensitivity-of-selectors
	const test =
		name === "target" && flagAt !== -1
			? String_substring(selector, nameEnd, flagAt) +
				" i" +
				String_substring(selector, flagAt, end)
			: String_substring(selector, nameEnd, end);
	const mirror =
		String_substring(selector, start, nameStart) + mirrorName + test;

	// If a mirror exists, the live attribute is hidden by that mirror's value.
	// https://drafts.csswg.org/selectors/#attribute-selectors
	//
	// That is `:is(original:not([mirror]), mirror)`, spelled as "not
	// neither" for what `:is()` would change in a stylesheet. It is
	// forgiving, so an invalid `[href^=]` would no longer invalidate
	// its rule, where the mirror's `:not()` still does. And the
	// `:where()` leaves the mirror alone to count towards specificity,
	// one attribute as the author wrote.
	// https://drafts.csswg.org/selectors/#specificity-rules
	return `${BEFORE_ORIGINAL}${original}:not([${mirrorName}]))):not(${mirror}))`;
}

/**
 * `selector` with internal attributes hidden and mirrored attributes matched
 * against their page-visible value. Null means the native selector is enough.
 */
export function rewriteAttributeSelectors(selector: string): string | null {
	if (String_indexOf(selector, "[") === -1) return null;

	let out = "";
	let last = 0;
	const tokens = new CssTokenizer(selector);
	for (
		let attribute = nextAttributeSelector(tokens);
		attribute;
		attribute = nextAttributeSelector(tokens)
	) {
		const replacement = pageVisible(selector, attribute);
		if (replacement === null) continue;
		out += String_substring(selector, last, attribute.start) + replacement;
		last = attribute.end;
	}

	return last === 0 ? null : out + String_substring(selector, last);
}

/**
 * `text` with every selector {@link rewriteAttributeSelectors} replaced put
 * back. CSSOM serializes the original and its copy for the mirror alike, so
 * what replaces the original as it is serialized is what the replacement is
 * serialized to.
 */
export function unrewriteAttributeSelectors(text: string): string {
	if (String_indexOf(text, MIRROR_PREFIX) === -1) return text;

	let out = "";
	let last = 0;
	const tokens = new CssTokenizer(text);
	for (
		let original = nextAttributeSelector(tokens);
		original;
		original = nextAttributeSelector(tokens)
	) {
		const start = original.start - BEFORE_ORIGINAL.length;
		if (start < last || !String_startsWith(text, BEFORE_ORIGINAL, start)) {
			continue;
		}
		const replacement = pageVisible(text, original);
		if (replacement === null || !String_startsWith(text, replacement, start)) {
			continue;
		}
		out +=
			String_substring(text, last, start) +
			String_substring(text, original.start, original.end);
		last = tokens.end = start + replacement.length;
	}

	return out + String_substring(text, last);
}
