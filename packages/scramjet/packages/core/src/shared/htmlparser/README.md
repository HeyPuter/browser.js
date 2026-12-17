# Vendored htmlparser2

The HTML/XML parser and serializer behind `rewriteHtml` / `unrewriteHtml`,
vendored from fb55's libraries and hardened to run in a realm whose globals
belong to the page. The tokenizer and most of the parser are in Rust, in
`rewriter/html`, and run in the rewriter's wasm module.

## Provenance

| Upstream                                                      | Version | Commit     | Here                                                                             |
| ------------------------------------------------------------- | ------- | ---------- | -------------------------------------------------------------------------------- |
| [htmlparser2](https://github.com/fb55/htmlparser2)            | 12.0.0  | `c73fec0c` | `rewriter/html/src/{tokenizer,parser,tags}.rs`, `Parser.ts`                      |
| [entities](https://github.com/fb55/entities)                  | 8.0.0   | `2322ee76` | `rewriter/html/src/decode.rs`, `decode_data.rs`; the escapers in `serializer.ts` |
| [dom-serializer](https://github.com/cheeriojs/dom-serializer) | 3.0.0   | `a2a7ced2` | `serializer.ts`                                                                  |
| [domhandler](https://github.com/fb55/domhandler)              | 6.0.1   | `8f660711` | `dom.ts` (rewritten, not ported)                                                 |

It replaces the `htmlparser2`, `domhandler`, `domutils` and `dom-serializer`
dependencies, and `patches/htmlparser2@12.0.0.patch`, which is folded in.
The root workspace still applies that patch to the other packages that
depend on htmlparser2.

## Files

In `rewriter/html/src`:

- `tokenizer.rs`, `decode.rs`: `Tokenizer.ts` and entities' `decode.ts`,
  ported line for line, comments and all, so a diff against upstream reads
  side by side.
- `parser.rs`: the half of `Parser.ts` that decides structure - the open
  element stack, implied closes, foreign content, tag name casing, start and
  end indices - also line for line.
- `tags.rs`: the tag name tables (`voidElements`, `openImpliesClose`, ...).
- `decode_data.rs`: entities' decode tries, as `u16` arrays. Generated from
  entities' `src/generated/decode-data-{html,xml}.ts` by decoding their
  base64 payloads (two bytes, little endian, per entry).
- `lower.rs`: `String.prototype.toLowerCase` over UTF-16.
- `recorder.rs`: the tokenizer's callbacks as events, for `Tokenizer.spec.ts`.

`rewriter/wasm/src/html.rs` exports all of it to JS.

Here:

- `Parser.ts`: the half of the parser that touches strings and handlers,
  with upstream's `Parser` interface. See below.
- `wasm.ts`: the hardened way into the wasm module.
- `dom.ts`: node classes and `DomBuilder`, the parser handler that builds
  the tree. It replaces domhandler and domelementtype.
- `serializer.ts`: dom-serializer's `render`, reduced to the options
  scramjet uses.
- `safe.ts`: the null-prototype containers everything above is built on.
- `index.ts`: `parseDocument`, `render`, and re-exports.

## How the two halves fit

The Rust parser does everything upstream's does except build strings and
call the handler. Wherever upstream's would call the handler, or touch a
string the handler gets, it writes an event - an opcode and some `i32`s - to
a buffer in wasm memory, and `Parser.ts` replays them: it calls the same
handlers with the same arguments, setting `startIndex` and `endIndex` to what
upstream's would have been at that moment.

Strings never cross. The events only say where in the input a name, text or
attribute value is, and `Parser.ts` cuts it from its own copy of the input
with upstream's `getSlice` - in V8, a sliced string that copies nothing. The
few names that aren't in the input (SVG's `clipPath` for `clippath`, `img`
for `image`, an implied `p`) are constants on both sides.

Indices have to agree for that, so the Rust side reads UTF-16 code units,
like `charCodeAt`. The input crosses as UTF-8 through `TextEncoder.encodeInto`
(native, and much faster than copying it a code unit at a time), and is
widened back in Rust. A string with a lone surrogate has no UTF-8 form, so
that one is copied a code unit at a time instead.

Deliberate departures from a line-by-line port, all for speed, none visible
to a handler:

- **Stepping.** `parse()` returns to JS after any character whose
  callbacks left events that may call a handler, and picks up where it left
  off. A handler that calls `pause()` therefore stops the tokenizer at the
  character upstream's stops at, without a call from Rust into JS per
  callback. Attribute names and values only update parser state, so they
  don't stop it.
- **Skipping.** In text, attribute values, tag and attribute names and
  RCDATA, upstream goes round its dispatch loop once per character and does
  nothing for most of them. Here those runs are skipped with one scan.
- **Tags.** Upstream's string-keyed `Set`s and `Map`s of tag names are a
  `Tag` enum, found once per name, and `match`es over it.
- **The open element stack** that `Parser.ts` mirrors (for the names
  `onclosetag` gets) is kept innermost last. Upstream's `unshift`/`shift`
  leave V8's fast path on an array without `Array.prototype`, and were the
  hottest code in the parser.

The Rust parser frees itself when JS calls `dispose()`, which
`parseDocument` and `IncrementalHtmlRewriter` do; a `FinalizationRegistry`
frees any other parser when it is collected.

## Behaviour differences from upstream

The parser is meant to be indistinguishable from stock htmlparser2 12.0.0
with scramjet's patch. The TypeScript port it replaced was fuzzed against
that (600k generated documents over every parser option, written in random
chunk sizes), comparing every parser event including start/end indices, plus
the serialized output. The Rust port was then fuzzed against the
TypeScript one: over 200k generated documents plus a set of large real
pages, every option set, random chunking, handlers left out at random,
pausing and resuming at random, and the parser reused after `reset()`,
comparing every handler call with its arguments and start/end indices. They
matched on all of it. Against upstream, nothing differs except:

- **Attributes named `__proto__` are kept.** Upstream stores attributes in a
  `{}`, where `attribs.__proto__ = v` calls the `Object.prototype` setter, so
  the attribute silently disappears. The browser keeps it, and so does this
  parser, because attribute records have no prototype.
- **A handler can't write to, end or resume the parser that is calling
  it.** That throws. Upstream would tokenize the new input in the middle of
  the old.

Also carried over from `patches/htmlparser2@12.0.0.patch`, and marked
`Scramjet` in the source:

- the `startingForeignContext` option (fragment parsing inside `<svg>` or
  `<math>`)
- the `scriptingEnabled` option, plus `<noscript>` as raw text when it is on
  (the default)
- `</p>` and `</br>` breaking out of foreign content

The patch's other `noscript` branch in `stateBeforeTagName` was dropped: it
compared against a sequence `specialStartSequences` can never return.

Removed because scramjet never used it:

- Parser: the `Tokenizer` option (custom tokenizer class), and the
  `isVoidElement` hook.
- entities: the string decoders (`decodeHTML` & co.), the encode trie and
  the parse-error reporting hooks in `EntityDecoder`.
- htmlparser2's `index.ts` helpers: feeds, `DomUtils`, the stream wrappers,
  `DefaultHandler`.
- domhandler: `prev`/`next`, start/end indices, the DOM-level-1 aliases
  (`childNodes`, `nodeType`...), the parse5 fields, `cloneNode`, the handler
  options and the element callback, plus the separate `script`/`style` node
  types (check `name` instead).
- dom-serializer: every option except `xmlMode`. Output is always what
  `{ encodeEntities: "utf8", decodeEntities: false }` produced.

## Hardening rules

Every markup sink in the client rewrites through this code, inside the page's
realm, so every builtin prototype and global is page-controlled at call time.
Module initialisation runs before any page script and is trusted. Anything
that runs later follows these rules; `tests/htmlparser/hardening.spec.ts`
checks them by instrumenting every builtin and failing if the parser touches
one.

| Upstream                                                         | Here                                                                                                                             |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `s.charCodeAt(i)`, `s.slice(a, b)`, `s.toLowerCase()` ...        | `String_charCodeAt(s, i)`, `String_slice(s, a, b)`, ... from `../snapshot`                                                       |
| `re.exec(s)`, `s.search(re)`                                     | `RegExp_exec(re, s)`                                                                                                             |
| `Math.min`, `Object.hasOwn`, `new Error`, `String.fromCodePoint` | the snapshot's `Math_min`, `Object_hasOwn`, `Error`, `String_fromCodePoint`                                                      |
| `new Set([...])`, `new Map([...])`                               | `new SafeSet([...])`, `new SafeMap([...])` (same `has`/`get`, backed by a null-prototype record)                                 |
| `[]` that is written to or read out of range                     | `nullArray()`, with `Array_push(a, x)`, `Array_shift(a)`, `Array_includes(a, x)`... instead of methods                           |
| `{}` used as a record                                            | `Object_create(null)` / `nullRecord()`                                                                                           |
| options objects from callers                                     | copied onto a null-prototype record (`toNullRecord`) before any read                                                             |
| classes                                                          | `Object_setPrototypeOf(Class.prototype, null)` after the declaration, so neither field reads nor writes reach `Object.prototype` |
| `for...of`, spread, destructuring of arrays, `for...in`          | indexed loops over `Object_keys(...)` or `.length`                                                                               |
| wasm-bindgen glue, `memory.buffer`, `view.length`                | the instance's raw exports, the snapshot's `WebAssembly_Memory_buffer`, lengths the Rust side reports                            |

Why arrays need a null prototype, not just snapshotted methods: `push` (and
`arr[arr.length] = x`) stores with `[[Set]]`. When the index isn't an own
property yet, that walks the prototype chain, finds any setter the page put
on `Array.prototype[n]`, and calls it instead of storing. Reads past the end
go to the page's getters the same way.

The wasm module is instantiated before any page script, through
`rewriters/wasmInstance.ts`. Everything `wasm.ts` does after that is a call
to a raw export, which takes and returns numbers, or a read or write of a
typed array index, neither of which consults a prototype.

## Backporting an upstream fix

1. Get the upstream diff, e.g.
   `git -C htmlparser2 diff v12.0.0 <fix> -- src/Tokenizer.ts src/Parser.ts`.
2. Apply it by hand to the Rust port: `Tokenizer.ts` to `tokenizer.rs`,
   `Parser.ts` to `parser.rs` - or, for a change to what a handler is called
   with, to `Parser.ts` here, adding an event to `parser.rs`'s `op` if the
   Rust side has to report something new. The ports keep upstream's names,
   order and comments, so each hunk has an obvious place to go.
3. If the fix changes upstream's specs or snapshots, copy them over (see
   below), rebuild the wasm (`./cv build wasm`), then run `pnpm test` and
   `pnpm lint` in `packages/core`.

## Tests

`packages/core/tests/htmlparser`, run with `pnpm test` in `packages/core`
against `rewriter/wasm/out`, which `./cv build wasm` builds
(`tests/setup-wasm.ts` loads it):

- `Tokenizer.spec.ts`, `Parser.spec.ts`, `Parser.events.spec.ts`,
  `__fixtures__/`: upstream's, with upstream's snapshot files verbatim.
  Only the imports differ, and `Parser.spec.ts` drops the custom-tokenizer
  test. `Tokenizer.spec.ts` drives the Rust tokenizer through
  `__fixtures__/Tokenizer.ts`, which needs a debug build (the default
  outside `RELEASE=1`).
- `Documents.spec.ts`: upstream's `WritableStream.spec.ts` without the
  stream wrapper, against upstream's snapshots (renamed).
- `serializer.spec.ts`: dom-serializer's spec, minus the cases for options
  that were removed.
- `dom.spec.ts`: the DOM builder and the scramjet parser options.
- `hardening.spec.ts`: prototype-pollution checks.

`cargo test -p html` in `rewriter` runs the Rust side's own unit tests.
