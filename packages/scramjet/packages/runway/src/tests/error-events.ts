import http from "node:http";
import type { AddressInfo } from "node:net";
import { serverTest } from "../testcommon.ts";

/**
 * What a page is told about an uncaught error - `window.onerror`'s five
 * arguments and the ErrorEvent's fields - compared with bare Chrome.
 *
 * The page does the comparing, with `assertConsistent`, and nothing here calls
 * the server's `pass`: that would settle a test on the bare browser's result.
 */

/** Logs everything the page is told. `O` is its origin, `X` the other one. */
const recorder = (cross: string) => `
window.LOG = [];
window.N = (v) => typeof v === "string"
	? v.split(location.origin).join("O").split("${cross}").join("X").replace(/#runway_token=[^:)\\s]*/g, "#T")
	: v;
window.E = (e) => typeof e === "object" && e !== null ? [e.name, N(e.message)] : [typeof e, N(e)];
window.EV = (e) => [Object.prototype.toString.call(e), N(e.message), N(e.filename), e.lineno, e.colno, E(e.error), e.isTrusted];
window.onerror = function (...a) {
	LOG.push(["onerror", a.length, N(a[0]), N(a[1]), a[2], a[3], E(a[4])]);
	return true;
};
window.LISTENER = (e) => { if (e instanceof ErrorEvent) LOG.push(["listener", ...EV(e)]); };
addEventListener("error", LISTENER);
addEventListener("unhandledrejection", (e) => { LOG.push(["unhandledrejection", E(e.reason), N(e.reason.stack)]); e.preventDefault(); });
window.WORKER = (url, options) => {
	const w = new Worker(url, options);
	w.onmessage = (e) => LOG.push(["in worker", ...e.data]);
	w.onerror = (e) => { LOG.push(["worker.onerror", ...EV(e)]); e.preventDefault(); };
	w.addEventListener("error", (e) => LOG.push(["worker listener", ...EV(e)]));
};
`;

const files: Record<string, string> = {
	"/throws.js":
		"// first line\nlet here = window.location.href;\n  throw new Error('external');\n",
	"/later.js":
		"setTimeout(function () {\n  throw new TypeError('later');\n}, 0);",
	"/syntax.js": "var ok = 1;\nvar = ;\n",
	"/module.js":
		"const here = location;\nexport {};\nthrow new Error('module');",
	"/native.js": "\n  document.querySelector('!!');",
	"/hooked.js":
		"\n  history.pushState(null, '', 'https://elsewhere.example/');",
	"/report.js": "\nreportError(new Error('reported'));",
	"/made.js": "\nwindow.MADE = new Error('made earlier');",
	"/reject.js": "\nPromise.reject(new Error('rejected'));",
	"/worker.js": "// worker\nself.location;\nthrow new Error('worker');",
	"/worker-imports.js": "importScripts('/imported.js');",
	"/imported.js": "\n\n throw new Error('imported');",
	"/worker-inside.js": "importScripts('/inside.js');",
	"/inside.js": `
const N = (v) => typeof v === "string" ? v.split(self.location.origin).join("O") : v;
const E = (e) => [e.name, e.message];
const log = [];
self.onerror = (...a) => { log.push(["onerror", a.length, N(a[0]), N(a[1]), a[2], a[3], E(a[4])]); return true; };
self.addEventListener("error", (e) => { log.push(["listener", N(e.message), N(e.filename), e.lineno, e.colno, E(e.error)]); });
self.addEventListener("unhandledrejection", (e) => { log.push(["rejection", E(e.reason)]); e.preventDefault(); });
setTimeout(function () {
	throw new Error("thrown inside");
}, 0);
setTimeout(function () {
	reportError(new Error("reported inside"));
}, 20);
setTimeout(function () {
	Promise.reject(new Error("rejected inside"));
}, 40);
setTimeout(function () {
	dispatchEvent(new ErrorEvent("error", { message: "made", filename: "mine.js", lineno: 7, colno: 8, error: new Error("e") }));
}, 60);
setTimeout(function () {
	postMessage(log);
}, 150);`,
	"/column.js": "let a = window.location; throw new Error('column');",
};

/**
 * `entries` is how much the page logs in bare Chrome: the test waits for that
 * much, and then a little longer for anything that should not have come.
 */
const errorTest = (
	name: string,
	entries: number,
	body: string,
	bodyAttributes = ""
) =>
	serverTest({
		name: `error-event-${name}`,
		async start(server) {
			let crossOrigin = "";
			const serveFile = (
				req: http.IncomingMessage,
				res: http.ServerResponse
			) => {
				let path = new URL(req.url!, "http://localhost").pathname;
				const headers: Record<string, string> = {
					"Content-Type": "application/javascript",
				};
				if (path.startsWith("/cors/")) {
					headers["Access-Control-Allow-Origin"] = "*";
					path = path.slice("/cors".length);
				}
				if (path === "/redirect.js") {
					res.writeHead(302, { Location: "/throws.js" });
					res.end();
				} else if (path === "/redirect-cross.js") {
					res.writeHead(302, { Location: `${crossOrigin}/throws.js` });
					res.end();
				} else if (files[path]) {
					res.writeHead(200, headers);
					res.end(files[path]);
				} else {
					res.writeHead(404);
					res.end("Not found");
				}
			};

			const cross = http.createServer(serveFile);
			await new Promise<void>((resolve) => cross.listen(0, resolve));
			crossOrigin = `http://localhost:${(cross.address() as AddressInfo).port}`;
			server.on("close", () => {
				cross.closeAllConnections();
				cross.close();
			});

			server.on("request", (req, res) => {
				if (new URL(req.url!, "http://localhost").pathname !== "/") {
					serveFile(req, res);
					return;
				}
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end(`<!doctype html>
<html><head><script>${recorder(crossOrigin)}</script></head>
<body ${bodyAttributes}>
${body.replaceAll("CROSS", crossOrigin)}
<script>runTest(async () => {
	for (let i = 0; i < 60 && LOG.length < ${entries}; i++) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 100));
	assertConsistent("log", LOG);
}, true);</script>
</body></html>`);
			});
		},
	});

const LOG_ATTRIBUTE =
	"LOG.push(['body', arguments.length, N(event), N(source), lineno, colno, E(error), N(arguments[1]), typeof this]); return true";

export default [
	errorTest("inline", 2, "<script>\n\nthrow new Error('inline');</script>"),
	errorTest("external", 2, "<script src='/throws.js'></script>"),
	errorTest("external-later", 2, "<script src='/later.js'></script>"),
	errorTest("external-syntax", 2, "<script src='/syntax.js'></script>"),
	errorTest("external-redirect", 2, "<script src='/redirect.js'></script>"),
	errorTest("module", 2, "<script type='module' src='/module.js'></script>"),
	errorTest(
		"eval-direct",
		2,
		"<script>\neval(\"\\n throw new Error('direct')\");</script>"
	),
	errorTest(
		"eval-indirect",
		2,
		"<script>\n(0, eval)(\"\\n throw new Error('indirect')\");</script>"
	),
	errorTest(
		"eval-sourceurl",
		2,
		"<script>\n(0, eval)(\"\\n throw new Error('named')\\n//# sourceURL=named.js\");</script>"
	),
	// without the position: see attribute-position below
	errorTest(
		"attribute",
		1,
		`<button id="b" onclick="throw new Error('attribute')"></button><script>
removeEventListener("error", LISTENER);
onerror = (...a) => { LOG.push(["attribute", N(a[0]), N(a[1]), E(a[4])]); return true; };
b.click();</script>`
	),
	errorTest("throw-string", 2, "<script>\nthrow 'a string';</script>"),

	// a native member throwing under an interceptor: the browser says scramjet's
	// own script threw, and natively it is the page's call
	errorTest("native-throw", 2, "<script src='/native.js'></script>"),
	errorTest("native-throw-hooked", 2, "<script src='/hooked.js'></script>"),
	errorTest(
		"native-throw-in-eval",
		2,
		"<script>\n(0, eval)(\"\\n document.querySelector('!!')\");</script>"
	),
	errorTest(
		"native-throw-in-builtin",
		2,
		"<script>\n['!!'].forEach(document.querySelector, document);</script>"
	),

	errorTest(
		"cross-origin-cors",
		2,
		"<script crossorigin src='CROSS/cors/throws.js'></script>"
	),

	errorTest("reporterror", 2, "<script src='/report.js'></script>"),
	errorTest(
		"reporterror-made-elsewhere",
		2,
		"<script src='/made.js'></script><script>\n\n\nreportError(MADE);</script>"
	),
	errorTest(
		"reporterror-string",
		2,
		"<script>\nreportError('a string');</script>"
	),
	errorTest("unhandledrejection", 1, "<script src='/reject.js'></script>"),

	errorTest("worker", 2, "<script>WORKER('/worker.js');</script>"),
	errorTest(
		"worker-module",
		2,
		"<script>WORKER('/worker.js', { type: 'module' });</script>"
	),
	errorTest(
		"worker-imported",
		2,
		"<script>WORKER('/worker-imports.js');</script>"
	),
	errorTest(
		"worker-inside",
		1,
		"<script>WORKER('/worker-inside.js');</script>"
	),

	// every way a handler gets to be the window's
	errorTest(
		"body-attribute-parsed",
		2,
		"<script src='/throws.js'></script>",
		`onerror="${LOG_ATTRIBUTE}"`
	),
	errorTest(
		"body-attribute-set",
		2,
		`<script>document.body.setAttribute("onerror", ${JSON.stringify(LOG_ATTRIBUTE)});</script><script src="/throws.js"></script>`
	),
	errorTest(
		"body-attribute-strict",
		2,
		`<script>document.body.setAttribute("onerror", ${JSON.stringify("'use strict'; " + LOG_ATTRIBUTE)});</script><script src="/throws.js"></script>`
	),
	errorTest(
		"body-attribute-called",
		1,
		`<script>document.body.setAttribute("onerror", ${JSON.stringify(LOG_ATTRIBUTE)}); onerror("a", "b", 1, 2, 3);</script>`
	),
	errorTest(
		"body-property",
		3,
		`<script>
const f = function (...a) { LOG.push(["body", this === window, a.length, N(a[0]), N(a[1]), a[2], a[3], E(a[4])]); return true; };
document.body.onerror = f;
LOG.push(["same", window.onerror === f, document.body.onerror === f]);</script><script src="/throws.js"></script>`
	),
	errorTest(
		"window-event",
		3,
		"<script>const old = onerror; onerror = function (...a) { LOG.push(['window.event', ...EV(window.event)]); return old.apply(this, a); };</script><script src='/throws.js'></script>"
	),
	errorTest(
		"prevented",
		3,
		"<script>addEventListener('error', (e) => setTimeout(() => LOG.push(['prevented', e.defaultPrevented])));</script><script src='/throws.js'></script>"
	),
	errorTest(
		"prototype-getters",
		3,
		`<script>addEventListener("error", (e) => {
	const get = (k) => Object.getOwnPropertyDescriptor(ErrorEvent.prototype, k).get.call(e);
	LOG.push(["getters", N(get("filename")), get("lineno"), get("colno"), N(get("message")), E(get("error"))]);
});</script><script src="/throws.js"></script>`
	),

	// the page's own events, which keep exactly what it put in them
	errorTest(
		"page-made",
		3,
		`<script>
const made = new ErrorEvent("error", { message: "m", filename: location.origin + "/~/sj/made.js", lineno: 3, colno: 4, error: 1 });
dispatchEvent(made);
LOG.push(["own", N(made.filename), made.lineno, made.colno]);</script>`
	),
	// given the browser's own values, and inside the browser's own report
	errorTest(
		"page-made-inside-real",
		4,
		`<script>
let nested = false;
const old = onerror;
onerror = function (...a) {
	if (!nested) {
		nested = true;
		dispatchEvent(new ErrorEvent("error", { message: "made", filename: "mine.js", lineno: 9, colno: 9 }));
	}
	return old.apply(this, a);
};</script><script src="/throws.js"></script>`
	),
	errorTest(
		"page-made-copy",
		4,
		`<script>
let copied = false;
addEventListener("error", (e) => {
	if (copied) return;
	copied = true;
	dispatchEvent(new ErrorEvent("error", e));
});</script><script src="/throws.js"></script>`
	),
	errorTest(
		"other-error-events",
		2,
		`<script>
window.XHR = () => { const x = new XMLHttpRequest(); x.onerror = (e) => LOG.push(["xhr", e.type, e.constructor.name]); x.open("GET", "http://localhost:1/"); x.send(); };
</script><img src="/missing.png" onerror="LOG.push(['img', arguments.length, event.type, event.constructor.name]); XHR()">`
	),

	// known to fail: muted errors. A script from another origin loaded without
	// CORS says "Script error." and nothing else, and its rejections are not
	// reported at all. Whether one was is known to the service worker alone -
	// see `errorLocation` in core's `client/errorevent.ts`
	errorTest("muted", 2, "<script src='CROSS/throws.js'></script>"),
	errorTest(
		"muted-despite-headers",
		2,
		"<script src='CROSS/cors/throws.js'></script>"
	),
	errorTest("muted-syntax", 2, "<script src='CROSS/syntax.js'></script>"),
	errorTest("muted-redirect", 2, "<script src='/redirect-cross.js'></script>"),
	errorTest("muted-rejection", 0, "<script src='CROSS/reject.js'></script>"),

	// known to fail: a column after something the rewriter changed on the same
	// line counts what it added, as it does in `error.stack`. Lines are right
	errorTest("column-after-rewrite", 2, "<script src='/column.js'></script>"),

	// known to fail: the attribute's own source is kept in a second attribute
	// ahead of the rewritten one, so a line break in it counts twice
	errorTest(
		"attribute-position",
		2,
		`<button id="b" onclick="
 throw new Error('attribute')"></button><script>b.click();</script>`
	),
];
