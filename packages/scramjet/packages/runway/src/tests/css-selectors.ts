import { rewriteCss, unrewriteCss } from "@mercuryworkshop/scramjet/bundled";
import { directTest, htmlTest, serverTest } from "../testcommon.ts";

// Attribute selectors in a stylesheet match the value the page wrote, not the
// rewritten one the document holds, and read back as the page wrote them.

const css = (body: string) => ({ type: "text/css", body });

/** A page with `head`, two links, and `js`, plus whatever else `routes` serves. */
function sheetTest(props: {
	name: string;
	js: string;
	head?: string;
	body?: string;
	routes?: Record<string, { type: string; body: string }>;
}) {
	return serverTest({
		name: props.name,
		start: async (server) => {
			server.on("request", (req, res) => {
				const path = req.url!.split("?")[0];
				const route = props.routes?.[path];
				if (path === "/") {
					res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
					res.end(`<!doctype html><html><head>${props.head ?? ""}</head><body>
<a id="in" class="k" href="/x" target="_blank">in</a><a id="out" class="k" href="https://other.example/x">out</a>${props.body ?? ""}
<script>
const $ = (id) => document.getElementById(id);
// the value of --name on both links: "1-" is a match on the internal one alone
const on = (name) => ["in", "out"].map((id) => getComputedStyle($(id)).getPropertyValue("--" + name) || "-").join("");
const newSheet = (text = "") => { const s = document.createElement("style"); s.textContent = text; document.head.append(s); return s; };
runTest(async () => {
${props.js}
}, true);
</script></body></html>`);
				} else if (route) {
					res.writeHead(200, { "Content-Type": route.type });
					res.end(route.body);
				} else {
					res.writeHead(404);
					res.end();
				}
			});
		},
	});
}

const S = `a[href^="/"]`;

export default [
	htmlTest({
		name: "css-selectors-operators",
		html: `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
a[href="/exact"] { color: rgb(255, 0, 0); }
a[href^="/pre"] { color: rgb(0, 128, 0); }
a[href$=".pdf"] { color: rgb(0, 0, 255); }
a[href*="mid"] { color: rgb(255, 165, 0); }
a[href^="http"]:not([href*="localhost"]) { color: rgb(128, 0, 128); }
img[src$="logo.png"] { color: rgb(7, 7, 7); }
[style*="url("] { outline: 3px solid rgb(1, 2, 3); }
</style></head><body>
<a id="a1" href="/exact">1</a><a id="a2" href="/prefix/x">2</a><a id="a3" href="/doc.pdf">3</a><a id="a4" href="/a/mid/b">4</a><a id="a5" href="https://external.example/">5</a>
<img id="i1" src="/logo.png"><div id="d1" style="background:url(/bg.png)">d</div>
<script>
runTest(async () => {
	const c = (id) => getComputedStyle(document.getElementById(id)).color;
	const out = { a1: c("a1"), a2: c("a2"), a3: c("a3"), a4: c("a4"), a5: c("a5"), i1: c("i1"), d1: getComputedStyle(document.getElementById("d1")).outlineColor };
	// and dynamically-set values
	const a6 = document.createElement("a"); a6.href = "/exact"; a6.id = "a6"; document.body.append(a6);
	const a7 = document.createElement("a"); a7.setAttribute("href", "/doc.pdf"); a7.id = "a7"; document.body.append(a7);
	out.a6 = c("a6"); out.a7 = c("a7");
	assertConsistent("css-attr-selectors", out);
}, true);
</script></body></html>`,
	}),

	sheetTest({
		name: "css-selectors-write-paths",
		head: `<link rel="stylesheet" href="/ext.css"><style>@import "/imp.css"; ${S}{--parsed:1} @media all{${S}{--media:1}} @scope (${S}){:scope{--scope:1}} body{& ${S}{--nested:1}}</style>`,
		routes: {
			"/ext.css": css(`${S}{--ext:1}`),
			"/imp.css": css(`${S}{--imp:1}`),
		},
		js: `
			const S = 'a[href^="/"]';
			for (const n of ["ext", "imp", "parsed", "media", "scope", "nested"]) assertEqual(on(n), "1-", n + ": " + on(n));
			const check = (n, write) => { write(S + "{--" + n + ":1}"); assertEqual(on(n), "1-", n + ": " + on(n)); };
			check("textContent", (t) => newSheet(t));
			check("innerHTML", (t) => { newSheet().innerHTML = t; });
			check("appended", (t) => { newSheet("b{}").append(t); });
			const sheet = newSheet().sheet;
			check("insertRule", (t) => sheet.insertRule(t));
			check("addRule", () => sheet.addRule(S, "--addRule:1"));
			check("addRuleNested", () => sheet.addRule("body", "& " + S + "{--addRuleNested:1}"));
			check("selectorText", () => { sheet.insertRule("zz{--selectorText:1}", 0); sheet.cssRules[0].selectorText = S; });
			check("grouping", (t) => { sheet.insertRule("@media all{}", 0); sheet.cssRules[0].insertRule(t); });
			check("styleRule", (t) => { sheet.insertRule("body{}", 0); sheet.cssRules[0].insertRule("& " + t); });
			const c = new CSSStyleSheet();
			document.adoptedStyleSheets = [c];
			check("replaceSync", (t) => c.replaceSync(t));
			await c.replace(S + "{--replace:1}");
			assertEqual(on("replace"), "1-", "replace");
			// follows the attribute as it changes
			$("out").href = "/y";
			assertEqual(on("replace"), "11", "after href=");
			$("in").setAttribute("href", "https://other.example/");
			assertEqual(on("replace"), "-1", "after setAttribute");
		`,
	}),

	sheetTest({
		name: "css-selectors-read-paths",
		head: `<style id="ps">${S}{--a:1}</style>`,
		js: `
			const S = 'a[href^="/"]';
			const eq = (n, actual, expected) => assertEqual(actual, expected, n + ": " + actual);
			const ps = $("ps");
			// it has to have been rewritten for reading it back to mean anything
			eq("applies", on("a"), "1-");
			eq("textContent", ps.textContent, S + "{--a:1}");
			eq("innerHTML", ps.innerHTML, S + "{--a:1}");
			eq("outerHTML", ps.outerHTML, '<style id="ps">' + S + "{--a:1}</style>");
			eq("data", ps.firstChild.data, S + "{--a:1}");
			eq("parsed selectorText", ps.sheet.cssRules[0].selectorText, S);
			eq("parsed cssText", ps.sheet.cssRules[0].cssText, S + " { --a: 1; }");
			const sheet = newSheet().sheet;
			const add = (t) => { sheet.insertRule(t, 0); return sheet.cssRules[0]; };
			const texts = [
				S + "{--z:1}", "@media all{" + S + "{--z:1}}", "@layer q{" + S + "{--z:1}}", "div{& " + S + "{--z:1}}",
				"@scope (" + S + ") to (b" + S.slice(1) + "){b{--z:1}}", "@supports selector(" + S + "){" + S + "{--z:1}}",
				"a[ HREF ^= '/a]\\\\'b' ], b:not([target=_blank]):hover, [src='x' i]{--z:1}",
			];
			for (const t of texts) assertConsistent("cssText " + t, add(t).cssText);
			const scope = add(texts[4]);
			eq("start", scope.start, S);
			eq("end", scope.end, 'b[href^="/"]');
			eq("no limits", add("@scope{b{}}").start, null);
			eq("conditionText", add(texts[5]).conditionText, "selector(" + S + ")");
			const rule = add("zz{}");
			rule.selectorText = S + ", b[target]";
			eq("selectorText set", rule.selectorText, S + ", b[target]");
			// the page's own text in the shape of ours is the page's
			const own = ':not(:where(:not([data-a]:not([data-b]))):not([data-b]))';
			eq("own", add(own + "{}").selectorText, own);
		`,
	}),

	sheetTest({
		name: "css-selectors-specificity",
		head: `<style>
			${S}{--first:attr} a.k{--first:class}
			a.k{--last:class} ${S}{--last:attr}
			a.k.k{--two:class} ${S}{--two:attr}
		</style>`,
		js: `
			assertEqual(on("first"), "classclass");
			assertEqual(on("last"), "attrclass");
			assertEqual(on("two"), "classclass");
		`,
	}),

	sheetTest({
		name: "css-selectors-tokens",
		body: `<b id="s" style="background:url(/bg.png)"></b><div id="host"><i id="slotted" href="/x"></i></div><form id="f" action="/s"></form><div id="g" style="display:grid"></div>`,
		js: String.raw`
			const S = 'a[href^="/"]';
			const has = (id, n) => getComputedStyle($(id)).getPropertyValue("--" + n);
			newSheet([
				"/* don't { [href] */ " + S + "{--comment:1}",
				'b::after{content:"a[href]{;}\\""}' + S + "{--string:1}",
				".x{background:url(data:x;[href]{)}" + S + "{--url:1}",
				'a[href="/x"][target="_blank"], a[title="]{;}"]{--two:1}',
				".sm\\:x\\{, " + S + "{--escape:1}",
				'[style*="url(/bg.png)"]{--style:1}',
				'form[action="/s"]{--action:1}',
				":root:has(" + S + ") " + S + "{--has:1}",
				'b ~ a, a:nth-child(1 of [href="/x"]){--nth:1}',
			].join("\n"));
			for (const n of ["comment", "string", "url", "two", "escape", "has", "nth"]) assertEqual(on(n), "1-", n + ": " + on(n));
			assertEqual(has("s", "style"), "1", "style");
			assertEqual(has("f", "action"), "1", "action");
			const root = $("host").attachShadow({ mode: "open" });
			$("host").setAttribute("data", "/d");
			root.innerHTML = '<style>:host([data="/d"]){--host:1} ::slotted([href="/x"]){--slotted:1}</style><slot></slot>';
			assertEqual(has("host", "host"), "1", "host");
			assertEqual(has("slotted", "slotted"), "1", "slotted");
		`,
	}),

	sheetTest({
		// a line may be named what an attribute is: not a selector, wherever it is
		name: "css-selectors-grid-line-names",
		body: `<div id="g"></div>`,
		js: `
			const s = newSheet('#g{display:grid;width:90px;grid-template-columns:[content] 30px [target] 60px [data]} @supports (grid-template-columns:[content] 1fr){' +
				'a[href^="/"]{--supports:1}} #g{grid-template-rows:[action] 5px;& ~ a, & [href]{--n:1}} a[href="/x"]{--after:1}');
			assertEqual(getComputedStyle($("g")).gridTemplateColumns, "[content] 30px [target] 60px [data]");
			assertEqual(getComputedStyle($("g")).gridTemplateRows, "[action] 5px");
			assertEqual(on("supports"), "1-", "supports");
			assertEqual(on("after"), "1-", "after");
			assertConsistent("text", s.textContent);
			assertConsistent("rules", [...s.sheet.cssRules].map((r) => r.cssText));
		`,
	}),

	sheetTest({
		// what the engine does not accept still takes its whole rule with it
		name: "css-selectors-invalid",
		js: `
			const sheet = newSheet().sheet;
			for (const bad of ["[href^=]", "[href=/x]", "[href=1]", "[target='x' q]"]) {
				let name = "none";
				try { sheet.insertRule("a, " + bad + "{--bad:1}"); } catch (e) { name = e.name; }
				assertEqual(name, "SyntaxError", bad + ": " + name);
			}
			newSheet("a, [href^=]{--bad:1} a[href='/x']{--good:1}");
			assertEqual(on("bad"), "--");
			assertEqual(on("good"), "1-", "good: " + on("good"));
		`,
	}),

	sheetTest({
		// https://html.spec.whatwg.org/multipage/semantics-other.html#case-sensitivity-of-selectors
		name: "css-selectors-target-case",
		js: `
			newSheet("a[target=_BLANK]{--ident:1} a[target='_BLANK']{--string:1} a[target='_BLANK' i]{--i:1} a[href='/X']{--href:1}");
			for (const n of ["ident", "string", "i"]) assertEqual(on(n), "1-", n + ": " + on(n));
			assertEqual(on("href"), "--");
			for (const s of ["[target=_BLANK]", "[target^='_BL']", "[target='_BLANK'i]"]) assertEqual(document.querySelectorAll(s).length, 1, s);
			assertEqual(document.querySelectorAll("a[href='/X']").length, 0);
		`,
	}),

	sheetTest({
		name: "css-selectors-nested-insertrule-url",
		body: `<div id="grouping"></div><div id="nested"></div>`,
		js: `
			const sheet = newSheet().sheet;
			sheet.insertRule("@media all{}", 0);
			sheet.cssRules[0].insertRule("#grouping{background:url(/grouping.png)}");
			sheet.insertRule("body{}", 0);
			sheet.cssRules[0].insertRule("#nested{background:url(/nested.png)}");
			// left as it was, the URL resolves to the proxy's own origin. The service
			// worker may still save such a request, but not the name it was made under
			const wanted = ["/grouping.png", "/nested.png"].map((p) => location.origin + p);
			let names = [];
			for (let i = 0; i < 40 && names.length < 2; i++) {
				await new Promise((r) => setTimeout(r, 50));
				names = performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.endsWith(".png")).sort();
			}
			assertEqual(names.join(), wanted.join());
		`,
	}),

	directTest({
		// linear, and within the regexp engine's stack
		name: "css-selectors-large-sheets",
		fn: ({ assert, assertEqual }) => {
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
				base: new URL("https://example.com/"),
			} as any;
			const data = "A".repeat(4 << 20);
			for (const [name, sheet] of Object.entries({
				"data: URI": `a{b:url(data:x;base64,${data})}a[href]{c:d}`,
				"quoted data: URI": `a{b:url("data:x;base64,${data}")}a[href]{c:d}`,
				"selector list": `${"a[href],".repeat(16000)}b{c:d}`,
				"list with no block": "[href],".repeat(16000),
				comments: `.g{x:[content] ${"/*a*/ ".repeat(200000)};}a[href]{c:d}`,
			})) {
				const start = performance.now();
				const rewritten = rewriteCss(sheet, context, meta);
				const back = unrewriteCss(rewritten, context);
				const took = performance.now() - start;
				// a data: URL past 2MB becomes a blob, which has no way back
				if (!name.endsWith("URI")) {
					assertEqual(back === sheet, true, `${name}: round trip`);
				}
				assertEqual(back.includes("scramjet-attr"), false, `${name}: read`);
				assertEqual(
					rewritten.includes("scramjet-attr-href"),
					name !== "list with no block",
					`${name}: rewritten`
				);
				assert(took < 3000, `${name}: took ${took}ms`);
			}
		},
	}),
];
