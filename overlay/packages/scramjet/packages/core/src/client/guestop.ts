/**
 * The guest-op seam: what the guest asked scramjet for, and what it got.
 *
 * Part of the sbxdiff overlay. It is not on main: `sbxdiff prepare` adds it to
 * a throwaway worktree, along with the hooks that call it.
 *
 * Why it exists: the differ pairs GUEST calls against guest calls -- a call
 * whose topmost JS frame is the page's own script. For an API scramjet leaves
 * alone, the guest's call IS the binding call and both sides record one. For an
 * API scramjet INTERCEPTS, the guest calls a trap, the trap calls the native,
 * and the native's record carries scramjet's script on top -- so it is filtered
 * out, and the sandbox contributes nothing to that API's sequence. Without this
 * seam the intercepted surface, which is the only surface scramjet can get
 * wrong, is invisible to the differ.
 *
 * Where it is recorded on main: every `Proxy`, `Trap` and `Intercept` member
 * installs through one `Slot`, and every guest entry into a slot goes through
 * one of four dispatchers (`dispatchApply`, `dispatchConstruct`,
 * `dispatchGet`, `dispatchSet`). Those four are the seam. They run inside the
 * objects the slot already installs, so nothing new is put on the page: the
 * member is still the slot's `Proxy`, still `[native code]`, still in
 * `box.unproxy`. (The fork this was ported from needed three hooks in three
 * different install paths to reach the same set; main consolidated them.)
 *
 * The hand-hooked seams are the ones no slot reaches:
 *
 *   - `shared/wrap.ts`   the rewriter's `location`/`parent`/`top` accessors
 *   - `shared/event.ts`  `wrapEvent`, a Proxy around ONE event object
 *   - `location.ts`      the stand-in `location` object
 *   - `nativeerror.ts`   the errors scramjet builds, with their text
 *
 * Inert unless the harness installed a recorder. When none is installed, the
 * recorder resolves to null, every slot's name is `""`, and each dispatcher
 * pays one property read.
 *
 * The recorder itself is NOT here. It lives in the runway harness
 * (`sbxdiff-guestop.js`), because it is measurement apparatus and scramjet
 * should not ship it. This file is only the seam.
 */

import { _WeakMap } from "@/shared/snapshot";

const GUESTOP = Symbol.for("sbxdiff.guestop");

export type GuestOpRecorder = {
	/** Runs `fn`, records it if this is the OUTERMOST interception. */
	around<T>(member: string, op: string, args: unknown[], fn: () => T): T;
	/** Declares, at install time, that `member` is intercepted. */
	note(member: string, kind: string): void;
	/** An error scramjet built, with its text. */
	threw(name: string, message: string): void;
	/**
	 * A recorder bound to another realm's own sink.
	 *
	 * main hooks a same-origin child frame (an `about:blank` iframe, a
	 * `document.open`ed one) from the PARENT's bundle, through
	 * `hookSubcontext`. The harness's probe never runs in that child, so there
	 * is no recorder on its global, and without this its ops would either be
	 * dropped or recorded through the parent's `document.createComment` --
	 * which the tracer attributes to the PARENT's realm, so the differ would
	 * pair a child frame's ops against the parent's oracle realm.
	 */
	forRealm?(global: object): GuestOpRecorder | null;
	/** A realm scramjet hooked that nothing records. Reported, never silent. */
	unrecorded?(why: string): void;
};

const byGlobal = new _WeakMap<object, GuestOpRecorder | null>();
/** The recorder on this bundle's own global, resolved once. */
let bundle: GuestOpRecorder | null | undefined;

/**
 * Take the recorder off `g`, if the probe put one there.
 *
 * Taken off the global the moment it is in hand. `Object.getOwnPropertyNames`
 * does not list symbols, but `Object.getOwnPropertySymbols` and
 * `Reflect.ownKeys` do, and `Symbol.keyFor` hands back "sbxdiff.guestop". An
 * instrument that names itself on the global of a page built to fingerprint its
 * environment is a tell. This runs from the client constructor, ahead of any
 * guest script.
 */
function take(g: object): GuestOpRecorder | null {
	const r = (g as Record<symbol, GuestOpRecorder | undefined>)[GUESTOP] ?? null;
	if (r) delete (g as Record<symbol, unknown>)[GUESTOP];

	return r;
}

/**
 * The recorder for the realm whose global is `global`, or null.
 *
 * Resolved per realm, not per bundle. A recorder is bound to the sink of the
 * realm it was created in, and the tracer attributes every record to that
 * realm. A client hooking a child realm therefore has to record through the
 * child's sink. Using its own bundle's sink would mis-attribute the child's ops
 * (see `forRealm`).
 */
export function guestOpRecorder(global: object): GuestOpRecorder | null {
	const known = byGlobal.get(global);
	if (known !== undefined) return known;

	if (bundle === undefined) {
		bundle = take(globalThis);
		byGlobal.set(globalThis, bundle);
		if (global === globalThis) return bundle;
	}

	let rec = take(global);
	if (!rec && bundle) {
		try {
			rec = bundle.forRealm?.(global) ?? null;
		} catch {
			rec = null;
		}
		if (!rec) bundle.unrecorded?.("subcontext without a recorder");
	}
	byGlobal.set(global, rec);

	return rec;
}

/**
 * The name to record a slot under, derived from the object that OWNS it.
 *
 * Main's call sites spell members several ways (`Element.prototype.x`,
 * `window.fetch`, `new Request`, a bare `host` from a loop over interfaces), and
 * only some of them map onto the tracer's vocabulary. The owner is
 * unambiguous: `slotFor` has already walked to the object that really holds the
 * member, which is the interface prototype, the global, or the interface object
 * for a static. That is exactly what the tracer names. Read at install time,
 * before any guest code exists to have replaced `constructor`.
 *
 *   Element.prototype + getAttribute  -> Element.getAttribute
 *   window            + fetch         -> Window.fetch
 *   window            + Request       -> Window.Request   (construct: Request.constructor)
 *   URL               + createObjectURL -> URL.createObjectURL
 *
 * `fallback` (the call site's own spelling) is used only when the owner has no
 * readable interface name.
 */
export function guestOpMemberName(
	owner: unknown,
	key: string | symbol,
	fallback: string
): string {
	const k =
		typeof key === "symbol" ? `[${String(key.description ?? "")}]` : key;
	let iface: unknown;
	try {
		if (typeof owner === "function") {
			iface = (owner as { name?: unknown }).name;
		} else if (owner && typeof owner === "object") {
			const c = (owner as { constructor?: unknown }).constructor;
			iface =
				typeof c === "function" ? (c as { name?: unknown }).name : undefined;
		}
	} catch {
		/* a throwing getter: fall back to the call site's spelling */
	}

	return typeof iface === "string" && iface ? `${iface}.${k}` : fallback;
}

/**
 * Record an error scramjet BUILT, with its text.
 *
 * `around` notes that a call threw, but only as an identity tag, because
 * reflecting on an arbitrary thrown object can run a page getter. Here it is
 * safe: `NativeErrors.stamp` calls this on an error scramjet constructed one
 * instruction earlier from its own snapshotted constructor.
 *
 * Error text is a first-class fingerprinting surface, and an API scramjet
 * handles in JS never reaches a Blink binding, so without this the oracle's
 * `kException` records would have nothing to compare against.
 *
 * Not depth-gated: an error is built inside the trap that rejects the call, so
 * it is always nested, but it is what the guest receives.
 */
export function guestOpThrow(
	rec: GuestOpRecorder | null,
	error: object
): void {
	if (!rec) return;
	const e = error as { name?: unknown; message?: unknown };
	rec.threw(
		typeof e.name === "string" ? e.name : "",
		typeof e.message === "string" ? e.message : ""
	);
}

/** `fn()`, recorded as one guest op when a recorder is installed. */
export function guestOpAround<T>(
	rec: GuestOpRecorder | null,
	member: string,
	op: string,
	args: unknown[],
	fn: () => T
): T {
	return rec ? rec.around(member, op, args, fn) : fn();
}

/**
 * Wrap a descriptor about to be installed so every guest entry through it is
 * recorded.
 *
 * **Only for a descriptor scramjet AUTHORED** (`location.ts` builds its own
 * closures and defines them onto a stand-in). A wrapper around a scramjet
 * closure is another scramjet closure, so the page sees no new class of
 * object. It must never be used on what a slot installs: that is a `Proxy`
 * over the native, and a plain wrapper around it loses `[native code]`, the
 * inherited prototype chain and `box.unproxy`. An anti-bot census reads exactly
 * that pair from a pristine child realm.
 *
 * Mutates in place. `get`/`set`/`value` only; a non-callable value has no call
 * to record, and a constructor keeps its own Proxy.
 */
export function recordGuestOps(
	rec: GuestOpRecorder | null,
	member: string,
	next: PropertyDescriptor
): void {
	if (!rec) return;

	if (typeof next.get === "function") {
		const inner = next.get;
		rec.note(member, "get");
		next.get = function (this: unknown) {
			return rec.around(member, "get", [], () => inner.call(this));
		};
	}
	if (typeof next.set === "function") {
		const inner = next.set;
		rec.note(member, "set");
		next.set = function (this: unknown, v: unknown) {
			return rec.around(member, "set", [v], () => inner.call(this, v));
		};
	}
	if (typeof next.value === "function") {
		const inner = next.value as (...a: unknown[]) => unknown;
		if (isConstructorish(inner)) return;
		rec.note(member, "call");
		next.value = function (this: unknown, ...args: unknown[]) {
			return rec.around(member, "call", args, () => inner.apply(this, args));
		};
		// `name` and `length` are read directly by fingerprinters
		try {
			Object.defineProperty(next.value, "name", {
				value: inner.name,
				configurable: true,
			});
			Object.defineProperty(next.value, "length", {
				value: inner.length,
				configurable: true,
			});
		} catch {
			/* frozen in some engine */
		}
	}
}

/** A non-writable `prototype` is what a class or native constructor has. */
function isConstructorish(fn: (...a: unknown[]) => unknown): boolean {
	const d = Object.getOwnPropertyDescriptor(fn, "prototype");

	return !!d && d.writable === false;
}
