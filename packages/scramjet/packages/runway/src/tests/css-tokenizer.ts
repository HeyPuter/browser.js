import {
	rewriteCss,
	rewriteUrl,
	unrewriteCss,
} from "@mercuryworkshop/scramjet/bundled";
import { directTest, serverTest } from "../testcommon.ts";

// What is a URL in a stylesheet and what only looks like one, down to the
// escapes, the comments and the ends the text is cut off at. Chrome is the
// judge: each sheet is one <style>, and what it loads, what its rules
// serialize to and what its text reads as have to be the same in both.

const BACKSLASH = "\\";

/**
 * One <style> per case. `U` in one is a URL of its own to load, and `#e` an
 * element of its own for it to apply to. A sheet's URLs read back absolute,
 * and with other escapes than the author's for the cases in `respelled`.
 */
function sheetsTest(
	name: string,
	cases: Record<string, string>,
	respelled: string[] = []
) {
	return serverTest({
		name,
		start: async (server) => {
			const names = Object.keys(cases);
			server.on("request", (req, res) => {
				const path = req.url!.split("?")[0];
				if (path === "/") {
					const styles = names.map((n) => {
						const text = cases[n]
							.replaceAll("U", `/load/${n}`)
							.replaceAll("#e", `#${n}`);

						return `<style data-case="${n}">${text}</style>`;
					});
					res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
					res.end(`<!doctype html><html><head>${styles.join("\n")}</head><body>
${names.map((n) => `<b id="${n}">x</b>`).join("")}
<script>
runTest(async () => {
	await new Promise((r) => (document.readyState === "complete" ? r() : addEventListener("load", r)));
	await new Promise((r) => setTimeout(r, 300));
	// a URL that was not rewritten resolves to the proxy's origin
	const loaded = performance.getEntriesByType("resource").map((e) => e.name);
	const own = (text) => text.replaceAll(location.origin, "");
	for (const style of document.querySelectorAll("style")) {
		const name = style.dataset.case;
		assertConsistent(name, {
			loads: [...new Set(loaded.filter((n) => n.startsWith(location.origin + "/load/" + name)).map(own).filter((n) => /^[^?]*/.exec(n)[0] === "/load/" + name))].sort(),
			rules: [...style.sheet.cssRules].map((r) => own(r.cssText)),
			text: ${JSON.stringify(respelled)}.includes(name) ? null : own(style.textContent),
		});
	}
}, true);
</script></body></html>`);
				} else {
					res.writeHead(200, {
						"Content-Type": req.headers.accept?.includes("text/css")
							? "text/css"
							: "text/plain",
					});
					res.end();
				}
			});
		},
	});
}

function createRewriteContext() {
	const context = {
		config: {},
		prefix: new URL("https://proxy.test/service/"),
		interface: {
			codecEncode: encodeURIComponent,
			codecDecode: decodeURIComponent,
		},
	} as any;
	const meta = {
		origin: new URL("https://example.com"),
		base: new URL("https://example.com/css/app.css"),
	} as any;

	return { context, meta };
}

export default [
	sheetsTest("css-tokenizer-import", {
		minified: `@import"U";`,
		comment: `@import/**/"U";`,
		uppercase: `@IMPORT "U";`,
		escaped: `@${BACKSLASH}69mport "U";`,
		cdo: `<!--@import"U";-->`,
		afterComment: `/* a */@import 'U' screen;`,
		escapedUrl: `@import u${BACKSLASH}72l(U);`,
		notFirst: `@import foo "U";`,
		badString: `@import "U\n";`,
	}),

	sheetsTest("css-tokenizer-not-urls", {
		string: `#e::after{content:"url(U)"}`,
		comment: `/* url(U) */ #e{color:red}`,
		importComment: `/* @import "U"; */ #e{color:red}`,
		namespace: `@namespace svg url(U);@namespace url("U");#e{color:red}`,
		dimension: `#e{background:1url(U);color:red}`,
		dashed: `#e{background:-url(U);color:red}`,
		space: `#e{background:url(U b);color:red}`,
		quoteInside: `#e{background:url(U"b);color:red}`,
		parenInside: `#e{background:url(U(b);color:red}`,
		badThenGood: `#e{background:url(U?1 b);background:url(U?2)}`,
		badEscapedParen: `#e{background:url(U?1 b${BACKSLASH});});background:url(U?2)}`,
	}),

	sheetsTest(
		"css-tokenizer-escapes",
		{
			name: `#e{background:u${BACKSLASH}72l(U)}`,
			nameQuoted: `#e{background:${BACKSLASH}55 rl("U")}`,
			paren: `#e{background:url(U?${BACKSLASH})b)}`,
			hex: `#e{background:url(U?${BACKSLASH}000041b)}`,
			continued: `#e{background:url("U?a${BACKSLASH}\nb")}`,
			quote: `#e{background:url("data:image/svg+xml,<svg xmlns=${BACKSLASH}"a${BACKSLASH}'/>")}`,
			quoteInString: `#e::before{content:"${BACKSLASH}"} url(x) {"}#e{background:url(U)}`,
		},
		["hex", "continued", "quote"]
	),

	sheetsTest("css-tokenizer-image-set", {
		string: `#e{background:image-set("U" 1x)}`,
		prefixed: `#e{background:-webkit-image-set('U' 1x)}`,
		uppercase: `#e{background:IMAGE-SET("U" 1x)}`,
		type: `#e{background:image-set("U" type("image/png") 1x)}`,
		mixed: `#e{background:image-set(url("U?1") 1x, "U?2" 9x)}`,
		fallback: `#e{background:image-set(var(--none, "U") 1x)}`,
		custom: `#e{--i:image-set("U" 1x);background:var(--i)}`,
		after: `#e{background:image-set("U" 1x);quotes:"a" "b"}`,
	}),

	// Each of these ends its sheet before the thing it is in the middle of
	sheetsTest("css-tokenizer-end-of-input", {
		importString: `@import "U`,
		importUnquoted: `@import url(U`,
		importQuotedUrl: `@import url("U"`,
		url: `#e{background:url(U`,
		quotedUrl: `#e{background:url("U`,
		comment: `#e{background:url(U)} /* url(x) a[href]{`,
		string: `#e{background:url(U);content:"a[href]{`,
		bracket: `#e{background:url(U)} a[href="/x"`,
		newlineInUrlString: `#e{background:url("U\n")} #e{color:red}`,
		newlineInString: `#e{content:"a\n;} #e{background:url(U)}`,
	}),

	serverTest({
		name: "css-tokenizer-values",
		start: async (server) => {
			server.on("request", (req, res) => {
				if (req.url !== "/") {
					res.writeHead(200, { "Content-Type": "text/plain" });
					res.end();

					return;
				}
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end(
					String.raw`<!doctype html><b id="b">x</b><script>
runTest(async () => {
	const b = document.getElementById("b");
	const at = (n) => location.origin + "/" + n;
	const look = (n) => assertConsistent(n, [b.getAttribute("style"), b.style.cssText, b.outerHTML]);
	b.style.background = "u\\72l(" + at("escaped") + ")"; look("escaped name");
	b.style.backgroundImage = 'image-set("' + at("set") + '" 1x)'; look("image-set");
	b.style.setProperty("--s", '"url(x)"'); look("string");
	assertConsistent("getPropertyValue", b.style.getPropertyValue("--s"));
	b.style.setProperty("--i", '@import "x"'); look("import is a word");
	assertConsistent("word", b.style.getPropertyValue("--i"));
	b.style.cssText = "--c: a/* url(x) */; background: url(" + at("paren") + "?\\))"; look("cssText");
	b.setAttribute("style", 'background: url("' + at("attr") + '" ), URL( ' + at("attr2") + ")"); look("attribute");
	b.style.cssText = "clip-path: path('M0 0L1 1')"; look("path");
	await new Promise((r) => setTimeout(r, 300));
	assertConsistent("loads", performance.getEntriesByType("resource").map((e) => e.name).filter((n) => !n.endsWith("/scramjet.js")).sort());
}, true);
</script>`
				);
			});
		},
	}),

	serverTest({
		name: "css-tokenizer-selectors",
		start: async (server) => {
			server.on("request", (_req, res) => {
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end(
					String.raw`<!doctype html><a id="a" href="/x" target="_blank">a</a><a id="b" href="https://other.example/">b</a><script>
runTest(async () => {
	const ids = (s) => { try { return [...document.querySelectorAll(s)].map((e) => e.id).join() } catch (e) { return e.name } };
	for (const s of [
		// comments anywhere between its tokens
		'[/**/href="/x"]', '[href/**/="/x"]', '[href=/**/"/x"/**/]', "a/* [ */[href='/x']/* ' */",
		// escapes in the name and the value
		'[h\\72 ef="/x"]', '[href="\\2f x"]', '[href="/\\\nx"]', "[href=\\/x]",
		// matchers, flags and namespaces
		'[href|="/x"]', '[href="/X" i]', '[target="_BLANK" s]', "[target~=_BLANK]", '[*|target]', "[href^=]", "[href='/x' i i]", "[]", "[=x]",
		// a newline ends a string
		'[href="/\nx"]',
	]) assertConsistent(s, [ids(s), document.getElementById("a").matches ? (() => { try { return document.getElementById("a").matches(s) } catch (e) { return e.name } })() : 0]);
	const sheet = document.head.appendChild(document.createElement("style")).sheet;
	for (const s of [
		'a[/**/href="/x"]', 'a[href="\\2f x"]', "--x[href]", "a[ HREF = \\/x ]",
		// CSSOM adds the quotes, and the flag of ours stays apart from the author's
		"a[target=_BLANK]", "a[target=_BLANK/**/i]", "a[target=xI], a[TARGET^=\\5f b i]", "a[target]",
	]) {
		sheet.insertRule(s + "{color:red}", 0);
		assertConsistent("rule " + s, [sheet.cssRules[0].cssText, getComputedStyle(a).color, getComputedStyle(b).color]);
		sheet.deleteRule(0);
	}
}, true);
</script>`
				);
			});
		},
	}),

	directTest({
		// text the rewriter has no business with comes back byte for byte, and so
		// does a URL that is spelled as the URL parser spells it
		name: "css-tokenizer-round-trip",
		fn: ({ assertEqual }) => {
			const { context, meta } = createRewriteContext();
			const url = "https://example.com/a";
			const pieces = [
				`url(${url})`,
				`url("${url}")`,
				`url( '${url}' )`,
				`u${BACKSLASH}72l(${url})`,
				`url(${url}${BACKSLASH})b)`,
				`url(${url} b)`,
				`url(#g)`,
				`url(data:x,${BACKSLASH}"${BACKSLASH} a)`,
				`url("data:x,'${BACKSLASH}" a")`,
				`image-set("${url}" 1x type("image/png"))`,
				`@import"${url}";`,
				`@namespace s url(${url});`,
				`@scope (a[href]) to ([src]){`,
				`a[href^="/"]{`,
				`[ /**/ target = '${BACKSLASH}'_B]' ]{`,
				`--x:[href]{`,
				`grid-template-columns:[content] 1fr;`,
				...`" ' /* */ ( ) [ ] { } ; : , <!-- --> ${BACKSLASH} \n \r\n a & # @ 1`.split(
					/ /
				),
				" ",
			];
			let seed = 1;
			const random = (n: number) => {
				seed = (seed * 1103515245 + 12345) & 0x7fffffff;

				return (seed >> 8) % n;
			};
			let rewrites = 0;
			for (let i = 0; i < 30000; i++) {
				let css = "";
				for (let left = 1 + random(12); left > 0; left--) {
					css += pieces[random(pieces.length)];
				}
				const rewritten = rewriteCss(css, context, meta);
				if (rewritten !== css) rewrites++;
				const back = unrewriteCss(rewritten, context);
				// a quote left open can put anything at all in a URL, which the URL
				// parser then respells. That much is lost, but only once
				if (back !== css) {
					assertEqual(
						/["']|url\([^)]*$/.test(css),
						true,
						`changed: ${css} -> ${back}`
					);
					assertEqual(
						unrewriteCss(rewriteCss(back, context, meta), context),
						back,
						`changed again: ${css}`
					);
				}
			}
			assertEqual(rewrites > 10000, true, `only ${rewrites} rewritten`);
		},
	}),

	directTest({
		name: "css-tokenizer-escaping",
		fn: ({ assertEqual }) => {
			const { context, meta } = createRewriteContext();
			const proxied = (url: string) => rewriteUrl(url, context, meta);
			const parens = proxied("/a(b)'c").replace(/[()']/g, "\\$&");
			for (const [css, expected] of [
				// what the URL is, and not how it is spelled, is what is rewritten
				["a{b:url(/a\\(b\\)\\'c)}", `a{b:url(${parens})}`],
				[`a{b:url("/a\\22 b")}`, `a{b:url("${proxied('/a"b')}")}`],
				[
					`a{b:url('/a(b)\\'c')}`,
					`a{b:url('${parens.replace(/\\([()])/g, "$1")}')}`,
				],
			]) {
				assertEqual(rewriteCss(css, context, meta), expected, css);
			}
		},
	}),

	directTest({
		// the time for twice the text is twice the time, whatever is left open
		name: "css-tokenizer-linear",
		timeoutMs: 60000,
		fn: ({ assert }) => {
			const { context, meta } = createRewriteContext();
			const time = (css: string) => {
				let best = Infinity;
				for (let i = 0; i < 3; i++) {
					const start = performance.now();
					unrewriteCss(rewriteCss(css, context, meta), context);
					best = Math.min(best, performance.now() - start);
				}

				return best;
			};
			for (const piece of [
				"url(",
				"url(a ",
				'"',
				"'a\n",
				"/*",
				"/* */",
				"[",
				"[href",
				"(",
				BACKSLASH,
				"a[href],",
				"{",
				"@import ",
				"image-set(",
				":not(:where(:not([href]:not([scramjet-attr-href]))",
			]) {
				const once = time(piece.repeat(2000));
				const eightfold = time(piece.repeat(16000));
				assert(
					eightfold < Math.max(once, 1) * 40,
					`${JSON.stringify(piece)}: ${once}ms, then ${eightfold}ms for eight times the text`
				);
			}
		},
	}),
];
