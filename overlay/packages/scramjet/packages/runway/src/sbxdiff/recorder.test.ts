/**
 * The guest-op recorder (`harness/scramjet/public/sbxdiff-guestop.js`) and the
 * names the core seam gives it, exercised without a browser.
 *
 * What these pin down are the properties the overlay's port to main ADDED, each
 * of which a silent regression would turn into a wrong verdict rather than a
 * failure:
 *
 *   - arguments are recorded as the guest passed them, not as an interceptor
 *     rewrote them in place (else: false proxy leaks, real input lost)
 *   - a child realm hooked from its parent records through the CHILD's sink
 *     (else: the child's ops are attributed to the parent realm)
 *   - the depth gate spans realms (else: scramjet's own cross-realm work reads
 *     as guest ops)
 *   - a realm nothing can record is counted, not silent
 *
 *   node --experimental-strip-types --no-warnings --test src/sbxdiff/recorder.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { apiNameFor, guestOps } from "./guestop.ts";
import { Kind, type Trace } from "./trace.ts";

const SOURCE = readFileSync(
	path.resolve(
		import.meta.dirname,
		"../harness/scramjet/public/sbxdiff-guestop.js"
	),
	"utf8"
);
const GUESTOP = Symbol.for("sbxdiff.guestop");

type Realm = { global: any; ctx: vm.Context; comments: string[] };

/** A realm with a document whose `createComment` is the sink. */
function realm(origin = "http://localhost:4500"): Realm {
	const comments: string[] = [];
	const ctx = vm.createContext({
		console: { info() {} },
		queueMicrotask,
		location: { origin },
	});
	const global = vm.runInContext("globalThis", ctx);
	global.document = {
		createComment(s: string) {
			comments.push(s);
		},
	};
	global.addEventListener = () => {};

	return { global, ctx, comments };
}

function install(r: Realm): any {
	vm.runInContext(SOURCE, r.ctx);
	const rec = r.global[GUESTOP];
	assert.ok(rec, "the probe installed a recorder");
	rec.flushNow = () => rec.flush();

	return rec;
}

/** Decode what a realm's sink received, the way the differ does. */
function decoded(r: Realm, realmId = 1) {
	const trace = {
		records: r.comments.map((s, i) => ({
			kind: Kind.BindingCall,
			level: 0,
			seq: i + 1,
			realm: realmId,
			topScript: 0,
			entryScript: 0,
			name: "Document.createComment",
			args: [{ t: 4, s }],
			result: { t: 0 },
		})),
	} as unknown as Trace;

	return guestOps(trace);
}

test("arguments are recorded as the guest passed them", () => {
	const r = realm();
	const rec = install(r);
	const args = ["/next"];
	rec.around("Location.assign", "call", args, () => {
		// what `location.ts` does: rewrite in place, then call the native
		args[0] = "http://localhost:4500/~/sj/abc/https%3A%2F%2Fexample.com%2Fnext";
	});
	rec.flushNow();
	const ops = decoded(r);
	assert.equal(ops.length, 1);
	const shown = JSON.stringify(ops[0]);
	assert.ok(shown.includes("/next"), shown);
	assert.ok(!shown.includes("/~/sj/"), `rewritten URL recorded: ${shown}`);
	assert.equal(ops[0].leak, null);
});

test("a real leak in a result is still flagged", () => {
	const r = realm();
	const rec = install(r);
	rec.around("Location.href", "get", [], () => "http://localhost:4500/~/sj/x");
	rec.flushNow();
	const ops = decoded(r);
	assert.equal(ops.length, 1);
	assert.equal(ops[0].leak, "proxy");
});

test("only the outermost entry is recorded", () => {
	const r = realm();
	const rec = install(r);
	rec.around("Element.getAttribute", "call", ["href"], () =>
		rec.around("Element.setAttribute", "call", ["x", "y"], () => 1)
	);
	rec.flushNow();
	const ops = decoded(r);
	assert.deepEqual(
		ops.map((o) => o.member),
		["Element.getAttribute"]
	);
	assert.equal(rec.stats().nested, 1);
});

test("a child realm records through its own sink", () => {
	const parent = realm();
	const child = realm();
	const rec = install(parent);
	const childRec = rec.forRealm(child.global);
	assert.ok(childRec, "forRealm made a recorder for the child");
	assert.notEqual(childRec, rec);
	// and did not leave anything on the child's global
	assert.equal(child.global[GUESTOP], undefined);

	childRec.around("Document.cookie", "get", [], () => "a=b");
	rec.flushNow();
	childRec.flush();
	assert.equal(decoded(parent).length, 0, "nothing went to the parent sink");
	assert.deepEqual(
		decoded(child).map((o) => o.member),
		["Document.cookie"]
	);
});

test("the depth gate spans realms", () => {
	const parent = realm();
	const child = realm();
	const rec = install(parent);
	const childRec = rec.forRealm(child.global);
	// a parent trap that reaches into the child it hooked is scramjet working
	rec.around("HTMLIFrameElement.contentWindow", "get", [], () =>
		childRec.around("Window.location", "get", [], () => 0)
	);
	rec.flushNow();
	childRec.flush();
	assert.equal(decoded(child).length, 0);
	assert.equal(decoded(parent).length, 1);
});

test("a realm nothing records is counted", () => {
	const r = realm();
	const rec = install(r);
	rec.unrecorded("subcontext without a recorder");
	assert.equal(rec.stats().unrecorded, 1);
	// and a realm with no sink at all yields no recorder rather than throwing
	const ctx = vm.createContext({});
	assert.equal(rec.forRealm(vm.runInContext("globalThis", ctx)), null);
});

test("owner-derived member names map onto the tracer's", () => {
	assert.equal(apiNameFor("Element.getAttribute", "call"), "Element.getAttribute");
	assert.equal(apiNameFor("Window.fetch", "call"), "Window.fetch");
	assert.equal(apiNameFor("Window.Request", "construct"), "Request.constructor");
	assert.equal(apiNameFor("Window.URL", "call"), "URL.constructor");
	assert.equal(
		apiNameFor("DedicatedWorkerGlobalScope.URL", "call"),
		"URL.constructor"
	);
	assert.equal(apiNameFor("URL.createObjectURL", "call"), "URL.createObjectURL");
	assert.equal(apiNameFor("Location.href", "get"), "Location.href.get");
	assert.equal(
		apiNameFor("WorkerLocation.href", "get"),
		"WorkerLocation.href.get"
	);
	// main's own call-site spellings still map, for anything named by hand
	assert.equal(apiNameFor("window.fetch", "call"), "Window.fetch");
	assert.equal(
		apiNameFor("Element.prototype.setAttribute", "call"),
		"Element.setAttribute"
	);
});
