/**
 * `DOMStringList`s whose contents scramjet decides - `location.ancestorOrigins`,
 * whose native list names the proxy's frames rather than the site's.
 *
 * A list cannot be constructed, so what the page is handed is a Proxy over a
 * real one: it keeps the real list's prototype, brand and `toString` tag, and
 * answers its indices from the strings it was given. The members live on the
 * prototype, so they are intercepted rather than copied onto the wrapper - the
 * same split `NamedNodeMap` uses in `dom/attr.ts` - and accept either the
 * wrapper or the list behind it as their receiver.
 *
 * https://html.spec.whatwg.org/multipage/common-dom-interfaces.html#the-domstringlist-interface
 */

import { ScramjetClient } from "@client/index";
import { Arguments, Returns, Type } from "@client/webidl";
import { indexOf } from "@client/dom/attr";
import {
	Object_getOwnPropertyDescriptor,
	Object_getPrototypeOf,
	Reflect_deleteProperty,
	Reflect_get,
	Reflect_has,
	Reflect_ownKeys,
	String,
	drain,
} from "@/shared/snapshot";

/**
 * A `DOMStringList` that says `strings`, made over `native`, whose own
 * contents are then never shown. `strings` is not copied: the list is a view
 * of it, the way a native list is a view of its owner's state.
 */
export function wrapStringList(
	client: ScramjetClient,
	native: DOMStringList,
	strings: string[]
): DOMStringList {
	client.box.stringListContents.set(native, strings);
	const prototype = Object_getPrototypeOf(native);

	const wrapper = new Proxy(native, {
		// the receiver is not forwarded for anything but an index: `length` is
		// an accessor, and a native accessor fails its brand check on a Proxy.
		// the interceptor behind it reads the contents off the real list
		get(target, prop, receiver) {
			const index = indexOf(prop);
			if (index !== -1) {
				if (index < strings.length) return strings[index];

				// past the end it is an ordinary lookup, which on a legacy
				// platform object skips its own (supported) indices entirely
				return Reflect_get(prototype, prop, receiver);
			}

			return Reflect_get(target, prop);
		},

		has(target, prop) {
			const index = indexOf(prop);
			if (index !== -1)
				return index < strings.length || Reflect_has(prototype, prop);

			return Reflect_has(target, prop);
		},

		ownKeys(target) {
			const keys: (string | symbol)[] = [];
			for (let i = 0; i < strings.length; i++) keys[keys.length] = String(i);
			// expandos, minus the native's indices, which are the proxy's frames
			const own = Reflect_ownKeys(target);
			for (const key of drain(own)) {
				if (indexOf(key) === -1) keys[keys.length] = key;
			}

			return keys;
		},

		getOwnPropertyDescriptor(target, prop) {
			const index = indexOf(prop);
			if (index !== -1) {
				if (index >= strings.length) return undefined;

				return {
					value: strings[index],
					writable: false,
					enumerable: true,
					configurable: true,
				};
			}

			return Object_getOwnPropertyDescriptor(target, prop);
		},

		deleteProperty(target, prop) {
			// a supported index cannot be deleted; anything else is ordinary
			const index = indexOf(prop);
			if (index !== -1) return index >= strings.length;

			return Reflect_deleteProperty(target, prop);
		},
	});
	client.box.stringListTargets.set(wrapper, native);

	return wrapper;
}

export default function (client: ScramjetClient, _self: Self) {
	/** The real list behind `list`, after the brand check every member owes. */
	const brand = (list: DOMStringList): DOMStringList => {
		const target = client.box.stringListTargets.get(list) ?? list;
		void new client.native.DOMStringList(target).length;

		return target;
	};

	/* eslint-disable scramjet-core/intercept-brand-check --
	   none of these can call `super`: `this` is the wrapper whenever the member
	   was reached through one, and a Proxy fails every native's brand check.
	   `brand(this)` runs the native `length` getter on the list behind it first
	   thing on every path, which is the same check. */
	client.Intercept(class extends DOMStringList {
		@Type("unsigned long")
		get length(): number {
			const list = brand(this);
			const strings = client.box.stringListContents.get(list);
			if (!strings) return new client.native.DOMStringList(list).length;

			return strings.length;
		}

		@Arguments("unsigned long")
		@Returns("DOMString?")
		item(index: number): string | null {
			const list = brand(this);
			const strings = client.box.stringListContents.get(list);
			if (!strings) return new client.native.DOMStringList(list).item(index);

			return index < strings.length ? strings[index] : null;
		}

		@Arguments("DOMString")
		@Returns("boolean")
		contains(string: string): boolean {
			const list = brand(this);
			const strings = client.box.stringListContents.get(list);
			if (!strings)
				return new client.native.DOMStringList(list).contains(string);

			for (const candidate of drain(strings)) {
				if (candidate === string) return true;
			}

			return false;
		}
	});
	/* eslint-enable scramjet-core/intercept-brand-check */
}
