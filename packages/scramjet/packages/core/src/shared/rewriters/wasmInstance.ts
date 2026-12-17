/**
 * The rewriter's wasm module, instantiated once and shared: the JS rewriter
 * (`wasm.ts`) uses its wasm-bindgen classes, the HTML parser
 * (`htmlparser/wasm.ts`) its raw exports.
 *
 * Relative imports only, so the parser's tests can load it without the
 * bundler's path aliases.
 */
import { initSync, type InitOutput } from "../../../rewriter/wasm/out/wasm.js";
import {
	ArrayBuffer_isView,
	Error,
	TextDecoder_decode,
	WebAssembly_Module,
	_Uint8Array,
} from "../snapshot";

let wasm_u8: Uint8Array | undefined;
export function setWasm(u8: Uint8Array | ArrayBuffer) {
	wasm_u8 = ArrayBuffer_isView(u8) ? u8 : new _Uint8Array(u8);
}

const MAGIC = "\0asm".split("").map((x) => x.charCodeAt(0));

let instance: InitOutput | undefined;

/** The module's exports, instantiating it the first time. */
export function initWasm(): InitOutput {
	if (instance) return instance;

	if (!wasm_u8)
		throw new Error("rewriter wasm not found (was setWasm called?)");

	if (![...wasm_u8.slice(0, 4)].every((x, i) => x === MAGIC[i]))
		throw new Error(
			"rewriter wasm does not have wasm magic (was it fetched correctly?)\nrewriter wasm contents: " +
				TextDecoder_decode(wasm_u8)
		);

	instance = initSync({
		module: new WebAssembly_Module(wasm_u8 as unknown as BufferSource),
	});

	return instance;
}
