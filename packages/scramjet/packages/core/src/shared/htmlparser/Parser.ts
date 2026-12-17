/**
 * htmlparser2's `Parser`, with its tokenizer and most of itself in Rust
 * (`rewriter/html`). See README.md.
 *
 * What is left here is everything that touches a string or a handler. The
 * Rust parser decides structure and reports, as a list of events in wasm
 * memory, every point where upstream's would call the handler; this replays
 * them. Names, text and attribute values are cut from this side's own copy of
 * the input with the same `getSlice` upstream has - the events only say
 * where - so no string is ever copied out of wasm.
 *
 * It mirrors the Rust parser's open element stack as strings, to hand
 * closed elements' names to `onclosetag`.
 */
import {
	Array_push,
	Array_shift,
	Error,
	FinalizationRegistry,
	FinalizationRegistry_register,
	FinalizationRegistry_unregister,
	Object_create,
	Object_hasOwn,
	Object_setPrototypeOf,
	RegExp_exec,
	String_fromCodePoint as fromCodePoint,
	String_slice,
	String_toLowerCase,
} from "../snapshot";
import {
	type NullRecord,
	type NullArray,
	nullArray,
	toNullRecord,
} from "./safe";
import {
	Header,
	html,
	i32,
	input,
	inputLength,
	inputMode,
	type ParserHandle,
	view,
} from "./wasm";

/**
 * Options for the streaming HTML/XML parser.
 */
export interface ParserOptions {
	/**
	 * Indicates whether special tags (`<script>`, `<style>`, and `<title>`) should get special treatment
	 * and if "empty" tags (eg. `<br>`) can have children.  If `false`, the content of special tags
	 * will be text only. For feeds and other XML content (documents that don't consist of HTML),
	 * set this to `true`.
	 * @default false
	 */
	xmlMode?: boolean;

	/**
	 * Decode entities within the document.
	 * @default true
	 */
	decodeEntities?: boolean;

	/**
	 * If set to true, all tags will be lowercased.
	 * @default !xmlMode
	 */
	lowerCaseTags?: boolean;

	/**
	 * If set to `true`, all attribute names will be lowercased. This has noticeable impact on speed.
	 * @default !xmlMode
	 */
	lowerCaseAttributeNames?: boolean;

	/**
	 * If set to true, CDATA sections will be recognized as text even if the xmlMode option is not enabled.
	 * NOTE: If xmlMode is set to `true` then CDATA sections will always be recognized as text.
	 * @default xmlMode
	 */
	recognizeCDATA?: boolean;

	/**
	 * If set to `true`, self-closing tags will trigger the onclosetag event even if xmlMode is not set to `true`.
	 * NOTE: If xmlMode is set to `true` then self-closing tags will always be recognized.
	 * @default xmlMode
	 */
	recognizeSelfClosing?: boolean;

	/**
	 * Seeds the parser's foreign-context stack so a chunk of markup can be
	 * parsed as though it were already inside an `<svg>` or `<math>` element.
	 *
	 * `"html"` (the default, equivalent to omitting the option) parses as
	 * regular HTML with no foreign context.
	 *
	 * Scramjet addition: fragment parsing (`innerHTML` on an SVG element).
	 * @default "html"
	 */
	startingForeignContext?: "svg" | "math" | "html";

	/**
	 * Whether HTML parsing treats `<noscript>` as a raw-text element.
	 *
	 * Scramjet addition: `DOMParser` parses with scripting disabled.
	 * @default true
	 */
	scriptingEnabled?: boolean;
}

/**
 * Parser callback interface used by the tokenizer.
 */
export interface Handler {
	onparserinit(parser: Parser): void;

	/**
	 * Resets the handler back to starting state
	 */
	onreset(): void;

	/**
	 * Signals the handler that parsing is done
	 */
	onend(): void;
	onerror(error: Error): void;
	onclosetag(name: string, isImplied: boolean): void;
	onopentagname(name: string): void;
	/**
	 *
	 * @param name Name of the attribute
	 * @param value Value of the attribute.
	 * @param quote Quotes used around the attribute. `null` if the attribute has no quotes around the value, `undefined` if the attribute has no value.
	 */
	onattribute(
		name: string,
		value: string,
		quote?: string | undefined | null
	): void;
	onopentag(
		name: string,
		attribs: { [s: string]: string },
		isImplied: boolean
	): void;
	ontext(data: string): void;
	oncomment(data: string): void;
	oncdatastart(): void;
	oncdataend(): void;
	oncommentend(): void;
	onprocessinginstruction(name: string, data: string): void;
}

/** `rewriter/html/src/parser.rs`'s `op`. */
const enum Op {
	Text = 0,
	TextEntity = 1,
	OpenTagName = 2,
	ClearTagName = 3,
	EndOpenTag = 4,
	Pop = 5,
	ImpliedBr = 6,
	AttribName = 7,
	AttribData = 8,
	AttribEntity = 9,
	AttribEnd = 10,
	Declaration = 11,
	ProcessingInstruction = 12,
	Comment = 13,
	Cdata = 14,
	End = 15,
	CloseTagName = 16,
}

/** `parser.rs`'s `name_kind`. */
const enum NameKind {
	Raw = 0,
	Lowered = 1,
	Adjusted = 2,
	Atom = 3,
}

/** `parser.rs`'s `cdata_as`. */
const enum CdataAs {
	Cdata = 0,
	Text = 1,
	Comment = 2,
}

/** `rewriter/html/src/tokenizer.rs`'s `QuoteType`. */
const enum QuoteType {
	NoValue = 0,
	Unquoted = 1,
	Single = 2,
	Double = 3,
}

/**
 * `rewriter/html/src/tags.rs`'s `ATOMS`, in the same order: the values of
 * upstream's `svgTagNameAdjustments`, then `img`, `p` and `br`.
 */
const atoms: NullArray<string> = nullArray([
	"altGlyph",
	"altGlyphDef",
	"altGlyphItem",
	"animateColor",
	"animateMotion",
	"animateTransform",
	"clipPath",
	"feBlend",
	"feColorMatrix",
	"feComponentTransfer",
	"feComposite",
	"feConvolveMatrix",
	"feDiffuseLighting",
	"feDisplacementMap",
	"feDistantLight",
	"feDropShadow",
	"feFlood",
	"feFuncA",
	"feFuncB",
	"feFuncG",
	"feFuncR",
	"feGaussianBlur",
	"feImage",
	"feMerge",
	"feMergeNode",
	"feMorphology",
	"feOffset",
	"fePointLight",
	"feSpecularLighting",
	"feSpotLight",
	"feTile",
	"feTurbulence",
	"foreignObject",
	"glyphRef",
	"linearGradient",
	"radialGradient",
	"textPath",
	"img",
	"p",
	"br",
]);

const DOCUMENT_TYPE = "doctype";

const reNameEnd = /\s|\//;

/**
 * Frees the Rust side of a parser nobody disposed of. Rewriting disposes of
 * every parser it makes; this is for any other.
 */
const registry =
	FinalizationRegistry &&
	new FinalizationRegistry<ParserHandle>((handle) => html().html_free(handle));

/**
 * The parser's options as `html.rs`'s `options()` reads them, resolved the
 * way upstream's constructors resolve them: the tokenizer's by destructuring
 * defaults (which only replace `undefined`), the parser's with `??`.
 */
function flags(options: ParserOptions, htmlMode: boolean): number {
	const xmlMode = options.xmlMode === undefined ? false : options.xmlMode;
	const decodeEntities =
		options.decodeEntities === undefined ? true : options.decodeEntities;
	const tokenizerSelfClosing =
		options.recognizeSelfClosing === undefined
			? xmlMode
			: options.recognizeSelfClosing;

	let bits = 0;
	if (xmlMode) bits |= 1 << 0;
	if (decodeEntities) bits |= 1 << 1;
	if (tokenizerSelfClosing) bits |= 1 << 2;
	if (htmlMode) bits |= 1 << 3;
	if (options.lowerCaseTags ?? htmlMode) bits |= 1 << 4;
	if (options.recognizeSelfClosing ?? !htmlMode) bits |= 1 << 5;
	if (options.recognizeCDATA) bits |= 1 << 6;
	if ((options.scriptingEnabled ?? true) !== false) bits |= 1 << 7;
	switch (options.startingForeignContext) {
		case "svg":
			bits |= 1 << 8;
			break;
		case "math":
			bits |= 2 << 8;
			break;
	}

	return bits;
}

/**
 * Incremental parser implementation.
 */
export class Parser {
	/** The start index of the last event. */
	startIndex = 0;
	/** The end index of the last event. */
	endIndex = 0;

	private tagname = "";
	private attribname = "";
	private attribvalue = "";
	private attribs: null | NullRecord<string> = null;
	/**
	 * The open elements, as the Rust parser has them: innermost last, below
	 * `depth`. Upstream keeps them innermost first, but `unshift` and `shift`
	 * leave V8's fast path on an array without `Array.prototype` and become
	 * the parser's hottest code. Stores at an index never reach a prototype
	 * here, so slots above `depth` are just overwritten later.
	 */
	private readonly stack: NullArray<string> = nullArray();
	private depth = 0;
	private readonly cbs: Partial<Handler>;
	private readonly lowerCaseTagNames: boolean;
	private readonly lowerCaseAttributeNames: boolean;
	/** We are parsing HTML. Inverse of the `xmlMode` option. */
	private readonly htmlMode: boolean;

	private readonly buffers: NullArray<string> = nullArray();
	private bufferOffset = 0;
	/** Indicates whether the parser has finished running / `.end` has been called. */
	private ended = false;

	/*
	 * Copied onto a null-prototype record: an option the caller left out must
	 * read as `undefined`, not as whatever the page put on `Object.prototype`.
	 */
	private readonly options: ParserOptions;
	private readonly flags: number;
	/** The Rust parser, or 0 once disposed of. */
	private handle: ParserHandle = 0;
	/** Whether events are being delivered, which a write can't interrupt. */
	private dispatching = false;

	constructor(cbs?: Partial<Handler> | null, options: ParserOptions = {}) {
		this.cbs = cbs ?? Object_create(null);
		this.options = options = toNullRecord<unknown>(
			options as NullRecord<unknown>
		) as ParserOptions;
		this.htmlMode = !this.options.xmlMode;
		this.lowerCaseTagNames = options.lowerCaseTags ?? this.htmlMode;
		this.lowerCaseAttributeNames =
			options.lowerCaseAttributeNames ?? this.htmlMode;
		this.flags = flags(options, this.htmlMode);
		this.create();
		this.cbs.onparserinit?.(this);
	}

	private create(): void {
		this.handle = html().html_new(this.flags);
		if (registry)
			FinalizationRegistry_register!(registry, this, this.handle, this);
	}

	/**
	 * Free the Rust side now, rather than whenever the parser is collected.
	 * Nothing but `reset()` may be called after.
	 *
	 * Scramjet addition.
	 */
	dispose(): void {
		if (this.handle === 0) return;
		if (registry) FinalizationRegistry_unregister!(registry, this);
		html().html_free(this.handle);
		this.handle = 0;
	}

	private get rust(): ParserHandle {
		if (this.handle === 0) throw new Error("the parser has been disposed of");
		return this.handle;
	}

	/**
	 * Writing, ending or resuming from a handler would run the Rust parser
	 * over the events still being delivered. Upstream would tokenize the new
	 * input in the middle of the old; here it is an error.
	 */
	private notDispatching(): void {
		if (this.dispatching) {
			throw new Error(
				"a parser's handler can't write to, end or resume that parser"
			);
		}
	}

	/** Take the Rust parser's indices, as they are after its last call. */
	private sync(): void {
		let memory = view();
		const header = this.handle >> 2;
		if (memory[header] === undefined) memory = i32();
		this.startIndex = memory[header + Header.StartIndex];
		this.endIndex = memory[header + Header.EndIndex];
	}

	/**
	 * Upstream's `tokenizer.parse()`: step the tokenizer to the end of its
	 * buffer, delivering events whenever it stops with some.
	 */
	private parse(): void {
		const exports = html();
		let done;
		do {
			done = exports.html_step(this.rust);
			this.dispatch();
		} while (!done);
		this.sync();
	}

	/** Upstream's `tokenizer.end()`. Its last event is `onend`'s. */
	private endTokenizer(): void {
		html().html_end(this.rust);
		this.dispatch();
	}

	/** Deliver the events the last call into the Rust parser left. */
	private dispatch(): void {
		const { cbs } = this;
		let memory = view();
		const header = this.handle >> 2;
		if (memory[header] === undefined) memory = i32();
		let at = memory[header + Header.EventsPtr] >> 2;
		const end = at + memory[header + Header.EventsLen];

		this.dispatching = true;
		try {
			while (at < end) {
				let op = memory[at];
				if (op === undefined) {
					// a handler's call into wasm grew memory
					memory = i32();
					op = memory[at];
				}
				this.startIndex = memory[at + 1];
				this.endIndex = memory[at + 2];
				at += 3;

				// Every operand is read before any handler runs.
				switch (op as Op) {
					case Op.Text: {
						const data = this.getSlice(memory[at], memory[at + 1]);
						at += 2;
						cbs.ontext?.(data);
						break;
					}
					case Op.TextEntity: {
						const cp = memory[at++];
						cbs.ontext?.(fromCodePoint(cp));
						break;
					}
					case Op.OpenTagName: {
						const name = this.readName(
							memory[at],
							memory[at + 1],
							memory[at + 2],
							memory[at + 3]
						);
						const pushed = memory[at + 4];
						at += 5;
						this.tagname = name;
						if (pushed) this.stack[this.depth++] = name;
						cbs.onopentagname?.(name);
						if (cbs.onopentag) this.attribs = Object_create(null);
						break;
					}
					case Op.CloseTagName: {
						this.dropBuffers(memory[at], memory[at + 1]);
						at += 2;
						break;
					}
					case Op.ClearTagName: {
						this.tagname = "";
						break;
					}
					case Op.EndOpenTag: {
						const isImplied = memory[at] !== 0;
						const isVoid = memory[at + 1] !== 0;
						at += 2;
						if (this.attribs) {
							cbs.onopentag?.(this.tagname, this.attribs, isImplied);
							this.attribs = null;
						}
						if (cbs.onclosetag && isVoid) {
							cbs.onclosetag(this.tagname, true);
						}
						this.tagname = "";
						break;
					}
					case Op.Pop: {
						const implied = memory[at++] !== 0;
						const element = this.stack[--this.depth];
						cbs.onclosetag?.(element, implied);
						break;
					}
					case Op.ImpliedBr: {
						cbs.onopentagname?.("br");
						cbs.onopentag?.("br", {}, true);
						cbs.onclosetag?.("br", false);
						break;
					}
					case Op.AttribName: {
						const name = this.getSlice(memory[at], memory[at + 1]);
						at += 2;
						this.attribname = this.lowerCaseAttributeNames
							? String_toLowerCase(name)
							: name;
						break;
					}
					case Op.AttribData: {
						this.attribvalue += this.getSlice(memory[at], memory[at + 1]);
						at += 2;
						break;
					}
					case Op.AttribEntity: {
						this.attribvalue += fromCodePoint(memory[at++]);
						break;
					}
					case Op.AttribEnd: {
						const quote = memory[at++] as QuoteType;
						cbs.onattribute?.(
							this.attribname,
							this.attribvalue,
							quote === QuoteType.Double
								? '"'
								: quote === QuoteType.Single
									? "'"
									: quote === QuoteType.NoValue
										? undefined
										: null
						);

						if (this.attribs && !Object_hasOwn(this.attribs, this.attribname)) {
							this.attribs[this.attribname] = this.attribvalue;
						}
						this.attribvalue = "";
						break;
					}
					case Op.Declaration: {
						const value = this.getSlice(memory[at], memory[at + 1]);
						at += 2;

						if (cbs.onprocessinginstruction) {
							/*
							 * In HTML mode, ondeclaration is only reached for DOCTYPE
							 * (the tokenizer routes everything else to bogus comments).
							 */
							const name = this.htmlMode
								? this.lowerCaseTagNames
									? DOCUMENT_TYPE
									: String_slice(value, 0, DOCUMENT_TYPE.length)
								: this.getInstructionName(value);
							cbs.onprocessinginstruction(`!${name}`, `!${value}`);
						}
						break;
					}
					case Op.ProcessingInstruction: {
						const value = this.getSlice(memory[at], memory[at + 1]);
						at += 2;

						if (cbs.onprocessinginstruction) {
							const name = this.getInstructionName(value);
							cbs.onprocessinginstruction(`?${name}`, `?${value}`);
						}
						break;
					}
					case Op.Comment: {
						const start = memory[at];
						const endIndex = memory[at + 1];
						at += 2;
						cbs.oncomment?.(this.getSlice(start, endIndex));
						cbs.oncommentend?.();
						break;
					}
					case Op.Cdata: {
						const value = this.getSlice(memory[at], memory[at + 1]);
						const as = memory[at + 2] as CdataAs;
						at += 3;

						if (as === CdataAs.Cdata) {
							cbs.oncdatastart?.();
							cbs.ontext?.(value);
							cbs.oncdataend?.();
						} else if (as === CdataAs.Text) {
							cbs.ontext?.(value);
						} else {
							cbs.oncomment?.(`[CDATA[${value}]]`);
							cbs.oncommentend?.();
						}
						break;
					}
					case Op.End: {
						if (cbs.onclosetag) {
							// Set the end index for all remaining tags
							this.endIndex = this.startIndex;
							for (let index = this.depth - 1; index >= 0; index--) {
								cbs.onclosetag(this.stack[index], true);
							}
						}
						cbs.onend?.();
						break;
					}
					default: {
						throw new Error(`unknown parser event ${op}`);
					}
				}
			}
		} finally {
			this.dispatching = false;
		}
	}

	/** An open tag's name, from an `Op.OpenTagName`'s operands. */
	private readName(
		kind: NameKind,
		start: number,
		end: number,
		atom: number
	): string {
		switch (kind) {
			case NameKind.Raw:
				return this.getSlice(start, end);
			case NameKind.Lowered:
				return String_toLowerCase(this.getSlice(start, end));
			case NameKind.Adjusted:
				this.dropBuffers(start, end);
				return atoms[atom];
			default:
				return atoms[atom];
		}
	}

	private getInstructionName(value: string) {
		const match = RegExp_exec(reNameEnd, value);
		let name = match === null ? value : String_slice(value, 0, match.index);

		if (this.lowerCaseTagNames) {
			name = String_toLowerCase(name);
		}

		return name;
	}

	/**
	 * Resets the parser to a blank state, ready to parse a new HTML document
	 */
	reset(): void {
		this.cbs.onreset?.();
		if (this.handle === 0) this.create();
		else html().html_reset(this.handle);
		this.tagname = "";
		this.attribname = "";
		this.attribvalue = "";
		this.attribs = null;
		this.stack.length = 0;
		this.depth = 0;
		this.startIndex = 0;
		this.endIndex = 0;
		this.cbs.onparserinit?.(this);
		this.buffers.length = 0;
		this.bufferOffset = 0;
		this.ended = false;
	}

	/**
	 * Resets the parser, then parses a complete document and
	 * pushes it to the handler.
	 * @param data Document to parse.
	 */
	parseComplete(data: string): void {
		this.reset();
		this.end(data);
	}

	private getSlice(start: number, end: number) {
		if (start === end) {
			return "";
		}

		while (start - this.bufferOffset >= this.buffers[0].length) {
			this.shiftBuffer();
		}

		let slice = String_slice(
			this.buffers[0],
			start - this.bufferOffset,
			end - this.bufferOffset
		);

		while (end - this.bufferOffset > this.buffers[0].length) {
			this.shiftBuffer();
			slice += String_slice(this.buffers[0], 0, end - this.bufferOffset);
		}

		return slice;
	}

	/**
	 * What `getSlice(start, end)` does to the buffers, without the slice: for
	 * names upstream reads and this side doesn't need. Where a later slice
	 * from outside the buffers lands depends on it.
	 */
	private dropBuffers(start: number, end: number): void {
		if (start === end) {
			return;
		}

		while (start - this.bufferOffset >= this.buffers[0].length) {
			this.shiftBuffer();
		}

		while (end - this.bufferOffset > this.buffers[0].length) {
			this.shiftBuffer();
		}
	}

	private shiftBuffer(): void {
		this.bufferOffset += this.buffers[0].length;
		Array_shift(this.buffers);
	}

	/**
	 * Parses a chunk of data and calls the corresponding callbacks.
	 * @param chunk Chunk to parse.
	 */
	write(chunk: string): void {
		if (this.ended) {
			this.cbs.onerror?.(new Error(".write() after done!"));
			return;
		}
		this.notDispatching();

		Array_push(this.buffers, chunk);
		input(chunk);
		if (html().html_write(this.rust, inputMode, inputLength)) {
			this.parse();
		}
	}

	/**
	 * Parses the end of the buffer and clears the stack, calls onend.
	 * @param chunk Optional final chunk to parse.
	 */
	end(chunk?: string): void {
		if (this.ended) {
			this.cbs.onerror?.(new Error(".end() after done!"));
			return;
		}

		this.notDispatching();
		if (chunk) this.write(chunk);
		this.ended = true;
		this.endTokenizer();
	}

	/**
	 * Pauses parsing. The parser won't emit events until `resume` is called.
	 */
	pause(): void {
		html().html_pause(this.rust);
	}

	/**
	 * Resumes parsing after `pause` was called.
	 */
	resume(): void {
		this.notDispatching();
		const exports = html();
		if (exports.html_resume(this.rust)) {
			this.parse();
		}

		while (exports.html_resume_next(this.rust)) {
			this.parse();
		}

		if (this.ended) this.endTokenizer();
	}
}

Object_setPrototypeOf(Parser.prototype, null);
