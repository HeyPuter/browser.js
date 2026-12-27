import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Frame, Page } from "playwright";
import { playwrightTest, serverTest } from "../../testcommon.ts";

// document.cookie is emulated against the proxy's own jar, so a script write
// has to be reflected in two places: back through document.cookie, and in the
// Cookie header of subsequent requests.
//
// Existing coverage (tests/cookies.ts) checks the server-to-script direction.
// These go the other way, which is the direction the classic pattern uses:
//   document.cookie = "csrftoken=…"; fetch("/api", {method: "POST"})
//
// A request made after a write has to carry it, however slow the controller's
// storage is, which is what the `orderTest`s below check.

const jarTest = (name: string, js: string) =>
	serverTest({
		name,
		autoPass: true,
		js,
		start: async (server) => {
			server.on("request", (req, res) => {
				if (res.headersSent) return;
				const path = (req.url || "/").split("?")[0];
				if (path === "/" || path === "/script.js") return;
				if (path === "/setcookie") {
					res.writeHead(200, {
						"Content-Type": "text/plain",
						"Set-Cookie": "srv=srvvalue; Path=/",
					});
					res.end("ok");
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }));
			});
		},
	});

type Tab = { page: Page; frame: Frame };
type OrderContext = {
	/** A new proxy tab, showing `path` of the test's site. */
	open: (path?: string) => Promise<Tab>;
	/** The Cookie header of the request for `path`, once the server has it. */
	cookieOf: (path: string) => Promise<string>;
	/**
	 * Keeps the store the controllers save the jar in locked until the returned
	 * function is called, so that nothing which waits for it can finish.
	 */
	lockStore: () => Promise<() => Promise<void>>;
};

const has = (cookies: string, cookie: string) =>
	cookies.split("; ").includes(cookie);

function check(condition: unknown, message: string) {
	if (!condition) throw new Error(message);
}

/**
 * Runs proxy tabs of its own against a server that notes each request's Cookie
 * header. The scramjet side is the only one there is, so it is the one judged.
 */
const orderTest = (name: string, fn: (ctx: OrderContext) => Promise<void>) =>
	playwrightTest({
		name,
		fn: async ({ page: harness }) => {
			const host = `${name}.test`;
			const seen = new Map<string, string>();
			const waiting = new Map<string, (cookies: string) => void>();
			const server = http.createServer((req, res) => {
				const path = req.url!;
				const cookies = req.headers.cookie ?? "";
				seen.set(path, cookies);
				waiting.get(path)?.(cookies);
				const headers: http.OutgoingHttpHeaders = {
					"content-type": "text/html",
					"cache-control": "no-store",
				};
				if (path === "/setcookie") headers["set-cookie"] = "srv=1; Path=/";
				res.writeHead(200, headers);
				if (path.startsWith("/echo")) return res.end(cookies);
				// `/early` writes and requests from the document's first script
				const script =
					path === "/early"
						? `document.cookie = "early=1; Path=/"; fetch("/early-fetch");`
						: "";
				res.end(
					`<!doctype html><script>${script}</script><title>up</title><body>${cookies}`
				);
			});
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			const pages: Page[] = [];
			const newPage = async (url: string) => {
				const page = await harness.context().newPage();
				pages.push(page);
				await page.goto(new URL(url, harness.url()).href);
				return page;
			};
			try {
				await fn({
					open: async (path = "/") => {
						const page = await newPage("/");
						await page.waitForFunction(() => (window as any).__runwayNavigate);
						await page.evaluate(
							([host, httpPort, path]) => {
								(window as any).__runwayCleartextSite = {
									roots: [host],
									httpPort,
								};
								(window as any).__runwayNavigate(`https://${host}${path}`);
							},
							[host, (server.address() as AddressInfo).port, path] as const
						);
						const frame = (await (await page.$("#testframe"))!.contentFrame())!;
						await frame.waitForFunction(() => document.title === "up");
						return { page, frame };
					},
					cookieOf: (path) =>
						new Promise<string>((resolve, reject) => {
							if (seen.has(path)) return resolve(seen.get(path)!);
							waiting.set(path, resolve);
							setTimeout(() => reject(new Error(`no request: ${path}`)), 10000);
						}),
					lockStore: async () => {
						const page = await newPage("/runway-fetch-transport.js");
						await page.evaluate(
							() =>
								new Promise<void>((resolve, reject) => {
									const open = indexedDB.open("__scramjet_controller", 1);
									open.onerror = () => reject(open.error);
									open.onsuccess = () => {
										const store = open.result
											.transaction("state", "readwrite")
											.objectStore("state");
										const spin = () => {
											store.get("cookies").onsuccess = () => {
												resolve();
												if (!(window as any).unlock) spin();
											};
										};
										spin();
									};
								})
						);
						return () => page.evaluate(() => void ((window as any).unlock = 1));
					},
				});
			} finally {
				await Promise.all(pages.map((page) => page.close()));
				server.closeAllConnections();
				server.close();
			}
		},
	});

/**
 * Runs `js` as a script of the page's own, which `evaluate` is not, and from a
 * timer, as the navigations destroy the context being evaluated.
 */
const runInPage = (frame: Frame, js: string) =>
	frame.evaluate((js) => {
		const s = document.createElement("script");
		s.textContent = `setTimeout(() => { ${js} })`;
		document.body.append(s);
	}, js);

/** Writes a cookie, makes one request in the same task, and expects it there. */
const sentWith = (kind: string, path: string, act: string) =>
	orderTest(
		`ckjar-script-cookie-sent-with-${kind}`,
		async ({ open, cookieOf, lockStore }) => {
			const { frame } = await open();
			await lockStore();
			await runInPage(frame, `document.cookie = "now=1; Path=/"; ${act}`);
			const cookies = await cookieOf(path);
			check(has(cookies, "now=1"), `${path} was sent "${cookies}"`);
		}
	);

/** Polls: how soon one tab hears of another's write is not promised. */
async function untilSent({ frame }: Tab, cookies: string[]) {
	await frame.waitForFunction(
		async (cookies) => {
			const sent = (await (await fetch("/echo")).text()).split("; ");
			return cookies.every((cookie) => sent.includes(cookie));
		},
		cookies,
		{ polling: 100, timeout: 5000 }
	);
}

export default [
	jarTest(
		"ckjar-write-then-read",
		`
			document.cookie = "a=1";
			assert(document.cookie.includes("a=1"), "document.cookie reads back its own write: " + document.cookie);
			document.cookie = "b=2; Path=/";
			assert(document.cookie.includes("b=2"), "a second cookie: " + document.cookie);
			assert(document.cookie.includes("a=1"), "the first one survives: " + document.cookie);
		`
	),
	jarTest(
		"ckjar-overwrite",
		`
			document.cookie = "o=first; Path=/";
			document.cookie = "o=second; Path=/";
			const matches = document.cookie.split("; ").filter((c) => c.startsWith("o="));
			assertDeepEqual(matches, ["o=second"], "overwriting replaces rather than duplicates: " + document.cookie);
		`
	),
	jarTest(
		"ckjar-delete",
		`
			document.cookie = "d=1; Path=/";
			assert(document.cookie.includes("d=1"), "precondition: " + document.cookie);
			document.cookie = "d=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT";
			assert(!document.cookie.includes("d=1"), "an expired cookie is gone: " + document.cookie);
			document.cookie = "e=1; Path=/";
			document.cookie = "e=1; Path=/; Max-Age=0";
			assert(!document.cookie.includes("e=1"), "Max-Age=0 removes it: " + document.cookie);
		`
	),
	jarTest(
		"ckjar-path-scoping",
		`
			document.cookie = "scoped=v; Path=/deep/other";
			assert(!document.cookie.includes("scoped=v"),
				"a cookie scoped to another path must not be readable here: " + document.cookie);
			document.cookie = "here=v; Path=/";
			assert(document.cookie.includes("here=v"), "Path=/ is readable: " + document.cookie);
		`
	),
	jarTest(
		"ckjar-value-encoding",
		`
			document.cookie = "enc=" + encodeURIComponent("a b&c=d");
			assert(document.cookie.includes("enc=a%20b%26c%3Dd"), "an encoded value round trips verbatim: " + document.cookie);
			document.cookie = "eq=x=y; Path=/";
			assert(document.cookie.includes("eq=x=y"), "a value containing = is preserved: " + document.cookie);
		`
	),
	jarTest(
		"ckjar-server-cookie-sent",
		`
			await fetch("/setcookie");
			const j = await (await fetch("/echo")).json();
			assert((j.cookie || "").includes("srv=srvvalue"), "a server-set cookie is sent: " + JSON.stringify(j.cookie));
			assert(document.cookie.includes("srv=srvvalue"), "and is visible to script: " + document.cookie);
		`
	),
	jarTest(
		"ckjar-script-cookie-sent-eventually",
		`
			document.cookie = "later=v; Path=/";
			await new Promise((r) => setTimeout(r, 300));
			const j = await (await fetch("/echo")).json();
			assert((j.cookie || "").includes("later=v"), "sent after a delay: " + JSON.stringify(j.cookie));
		`
	),
	jarTest(
		"ckjar-script-cookie-sent-after-request",
		`
			document.cookie = "afterreq=v; Path=/";
			await fetch("/echo");
			const j = await (await fetch("/echo")).json();
			assert((j.cookie || "").includes("afterreq=v"), "sent on the second request: " + JSON.stringify(j.cookie));
		`
	),

	sentWith("fetch", "/x", `fetch("/x");`),
	sentWith(
		"xhr",
		"/x",
		`const x = new XMLHttpRequest(); x.open("GET", "/x"); x.send();`
	),
	sentWith("img", "/x", `new Image().src = "/x";`),
	sentWith(
		"form",
		"/x",
		`const f = document.createElement("form"); f.method = "POST"; f.action = "/x";
		document.body.append(f); f.submit();`
	),
	sentWith(
		"link",
		"/x",
		`const a = document.createElement("a"); a.href = "/x";
		document.body.append(a); a.click();`
	),
	sentWith("location", "/x", `location.href = "/x";`),
	sentWith(
		"iframe",
		"/x",
		`const f = document.createElement("iframe"); f.src = "/x"; document.body.append(f);`
	),
	// written while the document is on its way out, by the navigation's own event
	sentWith(
		"beforeunload",
		"/x",
		`addEventListener("beforeunload", () => { document.cookie = "now=1; Path=/"; });
		document.cookie = "now=0; Path=/"; location.href = "/x";`
	),
	orderTest(
		"ckjar-script-cookie-sent-with-reload",
		async ({ open, lockStore }) => {
			const { frame } = await open("/reload");
			await lockStore();
			await Promise.all([
				frame.waitForNavigation(),
				runInPage(
					frame,
					`document.cookie = "now=1; Path=/"; location.reload();`
				),
			]);
			const cookies = await frame.evaluate(() => document.body.innerText);
			check(has(cookies, "now=1"), `the reload was sent "${cookies}"`);
		}
	),
	// before the document's port to the controller can have been connected
	orderTest(
		"ckjar-script-cookie-sent-from-first-script",
		async ({ open, cookieOf, lockStore }) => {
			const { frame } = await open();
			await lockStore();
			await runInPage(frame, `location.href = "/early";`);
			const cookies = await cookieOf("/early-fetch");
			check(has(cookies, "early=1"), `sent "${cookies}"`);
		}
	),
	orderTest(
		"ckjar-script-cookie-sent-from-popup",
		async ({ open, cookieOf, lockStore }) => {
			const { frame } = await open();
			await lockStore();
			await frame.evaluate(() => void window.open("/early"));
			const cookies = await cookieOf("/early-fetch");
			check(has(cookies, "early=1"), `sent "${cookies}"`);
		}
	),
	// an older write coming back around must not undo a newer one
	orderTest("ckjar-script-cookie-last-write-wins", async ({ open }) => {
		const { frame } = await open();
		const wrong = await frame.evaluate(async () => {
			const wrong: string[] = [];
			for (let i = 0; i < 50; i++) {
				document.cookie = `n=${i}a; Path=/`;
				document.cookie = `n=${i}b; Path=/`;
				for (let j = 0; j < 3; j++) {
					const sent = await (await fetch("/echo")).text();
					if (sent !== `n=${i}b`) wrong.push(`${i}.${j}: ${sent}`);
				}
			}
			return wrong;
		});
		check(!wrong.length, `${wrong.length} of 150 stale: ${wrong[0]}`);
	}),
	orderTest("ckjar-two-tabs-share-writes", async ({ open }) => {
		const a = await open();
		const b = await open();
		await a.frame.evaluate(() => void (document.cookie = "a=1; Path=/"));
		await untilSent(b, ["a=1"]);
		await b.frame.evaluate(() => void (document.cookie = "b=1; Path=/"));
		await untilSent(a, ["a=1", "b=1"]);
		// and a tab opened later starts from what they stored
		await untilSent(await open(), ["a=1", "b=1"]);
	}),
	// each tab writes before it can know of the other's write
	orderTest("ckjar-two-tabs-keep-both-writes", async ({ open, lockStore }) => {
		const a = await open();
		const b = await open();
		const unlock = await lockStore();
		await a.frame.evaluate(() => {
			document.cookie = "a=1; Path=/";
			document.cookie = "both=a; Path=/";
		});
		await b.frame.evaluate(() => {
			document.cookie = "b=1; Path=/";
			document.cookie = "both=b; Path=/";
			void fetch("/setcookie");
		});
		await b.frame.evaluate(() => new Promise((r) => setTimeout(r, 300)));
		await unlock();
		const all = ["a=1", "b=1", "both=b", "srv=1"];
		await untilSent(a, all);
		await untilSent(b, all);
		await untilSent(await open(), all);
	}),
];
