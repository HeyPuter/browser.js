import {
	URLMeta,
	isFragmentOnly,
	rewriteUrl,
	unrewriteUrl,
} from "@rewriters/url";
import { ScramjetContext } from "@/shared";
import {
	rewriteAttributeSelectors,
	unrewriteAttributeSelectors,
} from "@/shared/selectors";
import {
	RegExp_exec,
	String,
	String_endsWith,
	String_indexOf,
	String_replace,
	String_substring,
} from "@/shared/snapshot";

/**
 * A stylesheet's text up to and including the next `{`, `}` or `;`, or its
 * end. Strings, comments, unquoted `url()`s and escapes are taken whole, so
 * one of those inside them ends nothing. Every alternative can stop anywhere,
 * so this never backtracks.
 */
const statements =
	/(?:"(?:\\[^]|[^"\\\n\r\f]+)*"?|'(?:\\[^]|[^'\\\n\r\f]+)*'?|\/\*[^]*?(?:\*\/|$)|url\((?!\s*["'])(?:\\[^]|[^)\\]+)*\)?|\\[^]?|[^{};"'/\\u]+|[/u])*(?:[{};]|$)/gi;

/**
 * The start of a block that has no selector before its `{`: an at-rule other
 * than `@scope`, or a custom property. `[content]` there is a grid line name,
 * as in `@supports (grid-template-columns: [content] 1fr)`. (A selector in
 * `@supports selector()` is only parsed, so it needs no rewrite.)
 */
const notSelector = /^(?:\s|\/\*[^]*?\*\/)*(?:@(?!scope\b)|--)/i;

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
	if (String_indexOf(css, "[") === -1) {
		return rewriteCssValue(css, context, meta);
	}

	// `url(` in a selector is text to match, never a URL to load, so the URLs
	// are those of the text between one selector and the next
	let out = "";
	let last = 0;
	String_replace(css, statements, (statement: string, start: number) => {
		if (
			String_endsWith(statement, "{") &&
			String_indexOf(statement, "[") !== -1 &&
			RegExp_exec(notSelector, statement) === null
		) {
			out +=
				rewriteCssValue(String_substring(css, last, start), context, meta) +
				(rewriteAttributeSelectors(statement) ?? statement);
			last = start + statement.length;
		}

		return "";
	});

	return out + rewriteCssValue(String_substring(css, last), context, meta);
}

/** What the page wrote, from {@link rewriteCss}'s output or CSSOM's serialization of it. */
export function unrewriteCss(css: string, context: ScramjetContext) {
	return unrewriteCssValue(unrewriteAttributeSelectors(String(css)), context);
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
	return handleCss("rewrite", css, context, meta);
}

/** The inverse of {@link rewriteCssValue}. */
export function unrewriteCssValue(css: string, context: ScramjetContext) {
	return handleCss("unrewrite", css, context);
}

/**
 * Whether `css` has anything {@link handleCss} would change: a `url(` or an
 * `@import`, as its two expressions spell them. Most of what goes through here
 * - an animation's `transform`, a `--var` - has neither, and both expressions
 * cost far more than this to run over it.
 */
const mayHoldUrl = /(?i:url)\(|@import/;

export function cssMayHoldUrl(css: string): boolean {
	return RegExp_exec(mayHoldUrl, css) !== null;
}

function handleCss(
	type: "rewrite" | "unrewrite",
	css: string,
	context: ScramjetContext,
	meta?: URLMeta
) {
	// regex from vk6 (https://github.com/ading2210)
	const urlRegex =
		/(?i:url)\((?:\s*"((?:\\.|[^"])+)"\s*|\s*'((?:\\.|[^'])+)'\s*|((?!\s*['"])(?!\s*\))(?:\\.|[^)])+?))\)/gm;
	const Atruleregex =
		/@import\s+((?i:url)\s*?\(.{0,9999}?\)|['"].{0,9999}?['"]|.{0,9999}?)($|\s|;)/gm;
	css = String(css);
	if (!cssMayHoldUrl(css)) return css;
	css = css.replace(
		urlRegex,
		(
			match,
			doubleQuotedUrl: string | undefined,
			singleQuotedUrl: string | undefined,
			unquotedUrl: string | undefined
		) => {
			const url = doubleQuotedUrl ?? singleQuotedUrl ?? unquotedUrl;

			// https://drafts.csswg.org/css-values-4/#local-urls - a URL whose
			// first character is `#` is a reference to an element in the
			// document that uses the style (an SVG gradient, clip path, mask,
			// filter or marker). It is never resolved against a base, so a
			// rewritten one is an external resource that never renders
			if (isFragmentOnly(url)) return match;

			const encodedUrl =
				type === "rewrite"
					? rewriteUrl(url.trim(), context, meta!)
					: unrewriteUrl(url.trim(), context);

			// a callback - see the @import rewrite below
			return match.replace(url, () => encodedUrl);
		}
	);
	css = css.replace(Atruleregex, (match, importStatement: string) => {
		const rewritten = importStatement.replace(
			/^(url\(['"]?|['"]|)(.+?)(['"]|['"]?\)|)$/gm,
			(match: string, firstQuote: string, url: string, endQuote: string) => {
				if (firstQuote.startsWith("url")) {
					return match;
				}
				const encodedUrl =
					type === "rewrite"
						? rewriteUrl(url.trim(), context, meta!)
						: unrewriteUrl(url.trim(), context);

				return `${firstQuote}${encodedUrl}${endQuote}`;
			}
		);

		// a callback, not the string: a fragment is not percent-encoded, and
		// `$` in it would be read as a replacement pattern
		return match.replace(importStatement, () => rewritten);
	});

	return css;
}
