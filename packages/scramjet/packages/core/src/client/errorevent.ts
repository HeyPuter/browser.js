import {
	SCRIPT_LOCATION_NONE,
	type ScriptLocation,
} from "@client/singletonbox";
import type { ScramjetClient } from "@client/index";
import { isOwnScript } from "@client/nativeerror";
import { Reflect_get, String_startsWith } from "@/shared/snapshot";

/**
 * Whether `event` is an ErrorEvent. Brand checked through the saved native, so
 * nothing the page put on the object, or on the prototype, runs. The other
 * events named `error` - an image's, an XHR's - are not, and carry nothing of
 * the proxy's.
 */
export function isErrorEvent(client: ScramjetClient, event: unknown): boolean {
	try {
		void new client.native.ErrorEvent(event).lineno;

		return true;
	} catch {
		return false;
	}
}

/**
 * The script URL the page is told, for the one the browser has.
 *
 * Only a proxy URL has a site URL behind it. Anything else is already the
 * site's: a `//# sourceURL`, or the empty string eval'd code has.
 */
function siteScriptUrl(client: ScramjetClient, url: string): string {
	return String_startsWith(url, client.context.prefix.href)
		? client.unrewriteUrl(url)
		: url;
}

/**
 * Where the page is told an error happened, for an ErrorEvent the browser made:
 * `filename`, `lineno` and `colno`, which `window.onerror` is given as
 * arguments two to four.
 *
 * https://html.spec.whatwg.org/multipage/webappapis.html#report-an-exception
 *
 * This is the only place that decides it. The browser names the script that
 * threw, which is one of two things: a script of the site's, whose URL is the
 * one behind the proxy URL, or scramjet itself, where a native member threw
 * under an interceptor. Natively that is the page's call to the member, which
 * is the first frame of the error's stack that is not scramjet's.
 *
 * Nothing is muted: a script from another origin loaded without CORS should
 * report "Script error." and no location. That depends on the mode it was
 * fetched with and where its redirects ended, which only the service worker
 * sees and nothing here can find out.
 */
export function errorLocation(
	client: ScramjetClient,
	event: ErrorEvent
): ScriptLocation {
	const native = new client.native.ErrorEvent(event);
	const filename: string = native.filename;

	if (!isOwnScript(filename, client.config.maskedfiles)) {
		return {
			filename: siteScriptUrl(client, filename),
			lineno: native.lineno,
			colno: native.colno,
		};
	}

	const error = native.error;
	if (typeof error === "object" && error !== null) {
		// the stack is formatted when it is first read, and `shared/error.ts`
		// notes the frame then
		try {
			void Reflect_get(error, "stack");
		} catch {
			// a getter of the page's
		}

		const site = client.box.errorsites.get(error);
		if (site) {
			return {
				filename: siteScriptUrl(client, site.filename),
				lineno: site.lineno,
				colno: site.colno,
			};
		}
	}

	// a worker's error reaches the page without the error object. No location
	// is what the browser gives when it has none, and scramjet's is not one
	return SCRIPT_LOCATION_NONE;
}
