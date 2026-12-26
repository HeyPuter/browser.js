(() => {
	var e = {
			401(e, t, r) {
				r.d(
					t,
					{},
					{
						C: class {
							methods;
							id;
							sendRaw;
							counter = 0;
							promiseCallbacks = new Map();
							constructor(e, t, r) {
								((this.methods = e), (this.id = t), (this.sendRaw = r));
							}
							recieve(e) {
								if (null == e || "object" != typeof e) return;
								let t = e[this.id];
								if (null == t || "object" != typeof t) return;
								let r = t.$type;
								if ("response" === r) {
									let e = t.$token,
										r = t.$data,
										o = t.$error,
										i = this.promiseCallbacks.get(e);
									if (!i) return;
									(this.promiseCallbacks.delete(e),
										void 0 !== o ? i.reject(Error(o)) : i.resolve(r));
								} else if ("request" === r) {
									let e = t.$method,
										r = t.$args;
									this.methods[e](r)
										.then((e) => {
											this.sendRaw(
												{
													[this.id]: {
														$type: "response",
														$token: t.$token,
														$data: e?.[0],
													},
												},
												e?.[1]
											);
										})
										.catch((e) => {
											(console.error(e),
												this.sendRaw(
													{
														[this.id]: {
															$type: "response",
															$token: t.$token,
															$error: e?.toString() || "Unknown error",
														},
													},
													[]
												));
										});
								}
							}
							call(e, t, r = []) {
								let o = this.counter++;
								return new Promise((i, n) => {
									(this.promiseCallbacks.set(o, { resolve: i, reject: n }),
										this.sendRaw(
											{
												[this.id]: {
													$type: "request",
													$method: e,
													$args: t,
													$token: o,
												},
											},
											r
										));
								});
							}
						},
					}
				);
			},
		},
		t = {};
	function r(o) {
		var i = t[o];
		if (void 0 !== i) return i.exports;
		var n = (t[o] = { exports: {} });
		return (e[o](n, n.exports, r), n.exports);
	}
	((r.d = (e, t, o) => {
		var i = (t, o) => {
			for (var i in t)
				r.o(t, i) &&
					!r.o(e, i) &&
					Object.defineProperty(e, i, { enumerable: !0, [o]: t[i] });
		};
		(i(t, "get"), i(o, "value"));
	}),
		(r.o = (e, t) => Object.prototype.hasOwnProperty.call(e, t)),
		(r.r = (e) => {
			Object.defineProperties(e, {
				[Symbol.toStringTag]: { value: "Module" },
				__esModule: { value: !0 },
			});
		}));
	var o = {};
	((() => {
		r.r(o);
		var e = r(401);
		let t = {};
		addEventListener("message", (e) => {
			if (e.data && "object" == typeof e.data) {
				if (
					e.data.$sw$setCookieDone &&
					"object" == typeof e.data.$sw$setCookieDone
				) {
					let r = e.data.$sw$setCookieDone,
						o = t[r.id];
					o && (o(), delete t[r.id]);
				}
				if (
					e.data.$sw$initRemoteTransport &&
					"object" == typeof e.data.$sw$initRemoteTransport
				) {
					let { port: t, prefix: r } = e.data.$sw$initRemoteTransport,
						o = m(new URL(r).pathname).then((e) => {
							e
								? e.rpc.call("initRemoteTransport", t, [t])
								: console.error(
										"No relevant controller found for transport init"
									);
						});
					e.waitUntil(o);
				}
			}
		});
		class i {
			prefix;
			id;
			rpc;
			constructor(r, o, i) {
				((this.prefix = r),
					(this.id = o),
					(this.rpc = new e.C(
						{
							sendSetCookie: async ({ cookies: e, options: r }) => {
								let o = await self.clients.matchAll(),
									i = [],
									n = [],
									s =
										r?.destination === "document" ||
										r?.destination === "iframe";
								for (let a of o) {
									let o = Math.random().toString(36).substring(2, 10);
									(i.push(o),
										a.postMessage({
											$controller$setCookie: { cookies: e, options: r, id: o },
										}),
										s ||
											n.push(
												new Promise((e) => {
													t[o] = () => e(o);
												})
											));
								}
								if (n.length > 0) {
									let r,
										s = !1,
										a = new Promise((n) => {
											r = setTimeout(() => {
												if (!s) {
													let r = i.filter((e) => void 0 !== t[e]);
													console.error(
														`timed out waiting for set cookie response (deadlock?): cookies=${e.length} clients=${o.length} pending=${r.length}/${i.length} clientUrls=${o.map((e) => e.url).join(",")}`
													);
												}
												n();
											}, 1e3);
										});
									try {
										await Promise.race([
											a,
											Promise.any(n)
												.then(() => {
													s = !0;
												})
												.catch(() => {}),
										]);
									} finally {
										for (let e of (void 0 !== r && clearTimeout(r), i))
											delete t[e];
									}
								}
							},
						},
						"tabchannel-" + o,
						(e, t) => {
							i.postMessage(e, t);
						}
					)),
					(i.onmessage = (e) => {
						this.rpc.recieve(e.data);
					}),
					(i.onmessageerror = console.error),
					this.rpc.call("ready", void 0));
			}
		}
		let n = { reviveTimeout: 1e4 },
			s = "$controller$sw",
			a = new URL("/$controller$/prefixes", location.origin).href,
			l = [],
			c = !1,
			d = (async () => {
				try {
					let e = await caches.open(s),
						t = await e.match(a);
					if (t) {
						let e = await t.json();
						if (Array.isArray(e)) for (let t of e) "string" == typeof t && f(t);
					}
				} catch (e) {
					console.error("failed to load stored controller prefixes", e);
				} finally {
					c = !0;
				}
			})();
		function f(e) {
			return (
				!(!e || l.includes(e)) &&
				(l.push(e), l.sort((e, t) => t.length - e.length), !0)
			);
		}
		let u = [],
			p = new Map();
		function h(e) {
			let t = l.find((t) => e.startsWith(t));
			return (t && e.slice(t.length).split("/")[0]) || null;
		}
		async function m(e) {
			let t = u.find((t) => e.startsWith(t.prefix));
			if (t) return t;
			await d;
			let r = h(e);
			if (r)
				return new Promise((e) => {
					let t = p.get(r),
						o = !t;
					t || ((t = []), p.set(r, t));
					let i = setTimeout(() => {
							let t = p.get(r);
							if (t) {
								let e = t.indexOf(s);
								(-1 !== e && t.splice(e, 1), 0 === t.length && p.delete(r));
							}
							e(void 0);
						}, n.reviveTimeout),
						s = (t) => {
							(clearTimeout(i), e(t));
						};
					(t.push(s),
						o &&
							(async function (e) {
								for (let t of await self.clients.matchAll({
									includeUncontrolled: !0,
								}))
									t.postMessage({ $controller$swrevive: { id: e } });
							})(r));
				});
		}
		(addEventListener("message", (e) => {
			if (
				!e.data ||
				"object" != typeof e.data ||
				!e.data.$controller$init ||
				"object" != typeof e.data.$controller$init
			)
				return;
			let t = e.data.$controller$init,
				r = t.basePrefix;
			("string" != typeof r &&
				t.prefix.endsWith(t.id + "/") &&
				(r = t.prefix.slice(0, -(t.id.length + 1))),
				r &&
					e.waitUntil(
						(async function (e) {
							if ((await d, f(e)))
								try {
									let e = await caches.open(s);
									await e.put(
										a,
										new Response(JSON.stringify(l), {
											headers: { "content-type": "application/json" },
										})
									);
								} catch (e) {
									console.error("failed to store controller prefix", e);
								}
						})(r)
					));
			let o = u.findIndex((e) => e.id === t.id);
			-1 !== o && u.splice(o, 1);
			let n = new i(t.prefix, t.id, e.ports[0]);
			u.push(n);
			let c = p.get(t.id);
			if (c) for (let e of (p.delete(t.id), c)) e(n);
		}),
			addEventListener("install", () => {
				self.skipWaiting();
			}),
			addEventListener("activate", (e) => {
				e.waitUntil(clients.claim());
			}),
			r.d(
				o,
				{},
				{
					config: n,
					route: async function (e) {
						try {
							let t = new URL(e.request.url),
								r = await m(t.pathname);
							if (!r && !h(t.pathname)) return fetch(e.request);
							if (!r)
								return new Response(
									"Proxy controller for this page is gone; reload the proxy page.",
									{ status: 503, headers: { "content-type": "text/plain" } }
								);
							let o = await clients.get(e.clientId),
								i = [...e.request.headers],
								n = e.request.body ? await e.request.arrayBuffer() : null,
								s = await r.rpc.call(
									"request",
									{
										rawUrl: e.request.url,
										rawReferrer: e.request.referrer,
										rawReferrerPolicy: e.request.referrerPolicy,
										destination: e.request.destination,
										mode: e.request.mode,
										referrer: e.request.referrer,
										method: e.request.method,
										body: n,
										cache: e.request.cache,
										forceCrossOriginIsolated: !1,
										initialHeaders: i,
										rawClientUrl: o ? o.url : void 0,
										clientId: e.clientId || e.resultingClientId,
									},
									n instanceof ReadableStream || n instanceof ArrayBuffer
										? [n]
										: void 0
								);
							return new Response(s.body, {
								status: s.status,
								statusText: s.statusText,
								headers: s.headers,
							});
						} catch (e) {
							return (
								console.error("Service Worker error:", e), Response.error()
							);
						}
					},
					shouldRoute: function (e) {
						if (!c) return !0;
						let t = new URL(e.request.url);
						return (
							!!h(t.pathname) || u.some((e) => t.pathname.startsWith(e.prefix))
						);
					},
				}
			));
	})(),
		(self.$scramjetController = o));
})();
//# sourceMappingURL=controller.sw.js.map
