/**
 * The names of the attributes scramjet keeps for itself, shared by everything
 * that writes them (the HTML rewriter), hides them (`client/attributes.ts`)
 * or matches against them (`shared/selectors.ts`).
 */

import {
	String_startsWith,
	String_substring,
	String_toLowerCase,
} from "@/shared/snapshot";

/**
 * The prefix on every attribute scramjet keeps for itself.
 *
 * Matched without the trailing dash when *hiding*, case-insensitively, so
 * nothing under the name can be read or written by a page however it spells
 * it. A trailing dash is required when computing a mirror, and that is the
 * only form we ever write.
 */
const INTERNAL_PREFIX = "scramjet-attr";
export const MIRROR_PREFIX = "scramjet-attr-";

/**
 * Where a script element's original source is kept, in base64.
 *
 * Under the prefix every internal attribute shares, so it is hidden like the
 * rest - but not under the `scramjet-attr-` a mirror is named with. As
 * `scramjet-attr-script-source-src` it was also the mirror of a page's own
 * `script-source-src` attribute, and every lookup of that name found the
 * source instead.
 */
export const SCRIPT_SOURCE_ATTRIBUTE = "scramjet-attr_script-source";

/** Whether `qualifiedName` names an attribute of scramjet's own. */
export function isInternalAttribute(qualifiedName: string): boolean {
	return String_startsWith(String_toLowerCase(qualifiedName), INTERNAL_PREFIX);
}

/** The internal name mirroring `qualifiedName`. */
export function mirrorAttributeName(qualifiedName: string): string {
	return MIRROR_PREFIX + qualifiedName;
}

/**
 * The attribute `internalName` mirrors: `"scramjet-attr-src"` -> `"src"`.
 *
 * `""` for an internal attribute that mirrors nothing, and null for a name that
 * is not internal at all. The three cases are distinct - a caller walking the
 * attribute list surfaces the first, drops the second and passes the third
 * through.
 */
export function mirroredAttributeName(internalName: string): string | null {
	if (!isInternalAttribute(internalName)) return null;
	if (internalName === SCRIPT_SOURCE_ATTRIBUTE) return "";
	if (!String_startsWith(internalName, MIRROR_PREFIX)) return "";

	return String_substring(internalName, MIRROR_PREFIX.length);
}
