/**
 * The parser's way into the wasm module (`rewriter/html`, through
 * `rewriter/wasm/src/html.rs`).
 *
 * Only raw exports - functions of numbers - are called, straight off the
 * instance, and memory is read through typed arrays made from the snapshot's
 * constructors and `buffer` getter. Nothing here reaches the page's globals
 * or the wasm-bindgen glue, which does.
 */
import { initWasm } from "../rewriters/wasmInstance";
import {
	Int32Array,
	String_charCodeAt,
	String_isWellFormed,
	TextEncoder_encodeInto,
	Uint16Array,
	Uint8Array,
	WebAssembly_Memory_buffer,
} from "../snapshot";

/** A parser: the address of its `HtmlParser`, whose header comes first. */
export type ParserHandle = number;

/** `HtmlParser`'s header, in `i32`s from its address. */
export const enum Header {
	EventsPtr = 0,
	EventsLen = 1,
	StartIndex = 2,
	EndIndex = 3,
}

export interface HtmlExports {
	readonly memory: WebAssembly.Memory;
	html_input(units: number): number;
	html_new(flags: number): ParserHandle;
	html_free(parser: ParserHandle): void;
	html_write(parser: ParserHandle, mode: number, length: number): number;
	html_step(parser: ParserHandle): number;
	html_end(parser: ParserHandle): void;
	html_pause(parser: ParserHandle): void;
	html_resume(parser: ParserHandle): number;
	html_resume_next(parser: ParserHandle): number;
	html_running(parser: ParserHandle): number;
	html_reset(parser: ParserHandle): void;
}

let exports: HtmlExports | undefined;

export function html(): HtmlExports {
	return (exports ??= initWasm() as unknown as HtmlExports);
}

let buffer: ArrayBuffer | undefined;
let int32: Int32Array | undefined;
let uint16: Uint16Array;

/** Remake the views if memory grew (which detaches the old buffer). */
function refresh(): void {
	const current = WebAssembly_Memory_buffer(html().memory);
	if (current !== buffer) {
		buffer = current;
		int32 = new Int32Array(current);
		uint16 = new Uint16Array(current);
	}
}

/**
 * Memory as `i32`s, current as of now. A view goes dead - every read
 * `undefined` - when memory grows, which any call into wasm may do: a handler
 * that parses something else, say.
 */
export function i32(): Int32Array {
	refresh();
	return int32!;
}

/**
 * The last view {@link i32} made, without checking it is current: the
 * getter behind that check costs more than the reads it guards. A view of
 * memory that has since grown reads `undefined` at every index, without
 * consulting a prototype, so read through this and call {@link i32} for a
 * fresh one when a read that can't be `undefined` is.
 */
export function view(): Int32Array {
	return int32 ?? i32();
}

/** How the last {@link input} was written: one of `html.rs`'s `INPUT_*`. */
export let inputMode = 0;
/** And how long it is, in bytes (UTF-8) or code units (UTF-16). */
export let inputLength = 0;

/**
 * Put `chunk` in the input buffer for the next call to take.
 *
 * As UTF-8, through `encodeInto`, which is native and fast; the Rust side
 * widens it back to the same code units. A string with a lone surrogate has
 * no UTF-8 form, so that one is copied unit by unit instead.
 */
export function input(chunk: string): void {
	const { length } = chunk;
	const pointer = html().html_input(length);
	refresh();

	if (String_isWellFormed !== undefined && String_isWellFormed(chunk)) {
		const { written } = TextEncoder_encodeInto(
			chunk,
			new Uint8Array(buffer!, pointer, length * 3)
		);
		inputMode = 0;
		inputLength = written;
		return;
	}

	const at = pointer >> 1;
	for (let index = 0; index < length; index++) {
		uint16[at + index] = String_charCodeAt(chunk, index);
	}
	inputMode = 1;
	inputLength = length;
}
