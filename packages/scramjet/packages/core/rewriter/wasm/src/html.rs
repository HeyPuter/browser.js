//! The HTML parser's interface to JS (`src/shared/htmlparser/wasm.ts`).
//!
//! Plain exports taking and returning numbers, not `#[wasm_bindgen]` ones:
//! the parser runs in the page's realm, and JS calls these straight off the
//! instance's exports, past glue that reaches for the page's globals. A
//! parser is a pointer to an [`HtmlParser`], whose [`Header`] JS reads
//! directly out of memory after each call.
//!
//! Input goes through one scratch buffer: JS asks [`html_input`] for room,
//! writes the chunk there - UTF-8 from `TextEncoder.encodeInto`, or UTF-16
//! code units when the string has a lone surrogate UTF-8 can't carry - and
//! the next call takes it as UTF-16.

use std::{cell::UnsafeCell, rc::Rc};

use html::{
	parser::{ForeignContext, Parser, ParserOptions},
	tokenizer::TokenizerOptions,
};

/// What JS reads after each call, at the parser's address.
#[repr(C)]
struct Header {
	/// Where the events are, and how many `i32`s.
	events_ptr: u32,
	events_len: u32,
	start_index: i32,
	end_index: i32,
}

impl Header {
	const fn new() -> Self {
		Header {
			events_ptr: 0,
			events_len: 0,
			start_index: 0,
			end_index: 0,
		}
	}
}

#[repr(C)]
pub struct HtmlParser {
	header: Header,
	parser: Parser,
}

impl HtmlParser {
	fn sync(&mut self) -> &mut Self {
		let state = &self.parser.state;
		self.header = Header {
			events_ptr: state.events.as_ptr() as u32,
			events_len: state.events.len() as u32,
			start_index: state.start_index,
			end_index: state.end_index,
		};
		self
	}
}

struct Scratch(UnsafeCell<Vec<u16>>);
// SAFETY: wasm32-unknown-unknown is single-threaded.
unsafe impl Sync for Scratch {}
static SCRATCH: Scratch = Scratch(UnsafeCell::new(Vec::new()));

/// Input written as UTF-8.
const INPUT_UTF8: u32 = 0;
/// Input written as UTF-16 code units.
const INPUT_UTF16: u32 = 1;

/// Room for a chunk of `units` code units, as UTF-8 (at most three bytes a
/// unit) or as UTF-16.
#[unsafe(no_mangle)]
pub extern "C" fn html_input(units: u32) -> *mut u16 {
	// SAFETY: single-threaded, and no other reference to it is live.
	let scratch = unsafe { &mut *SCRATCH.0.get() };
	let needed = (units as usize * 3).div_ceil(2);
	if scratch.len() < needed {
		scratch.resize(needed, 0);
	}
	scratch.as_mut_ptr()
}

/// The chunk JS just wrote to the scratch buffer: `len` bytes of UTF-8 or
/// `len` code units of UTF-16.
fn take_input(mode: u32, len: u32) -> Rc<[u16]> {
	// SAFETY: single-threaded, and no other reference to it is live.
	let scratch = unsafe { &*SCRATCH.0.get() };
	let len = len as usize;
	if mode == INPUT_UTF16 {
		return Rc::from(&scratch[..len]);
	}

	debug_assert_eq!(mode, INPUT_UTF8);
	// SAFETY: `html_input` sized the buffer for this, and u16 has no
	// invalid bit patterns as bytes.
	let bytes = unsafe { std::slice::from_raw_parts(scratch.as_ptr().cast::<u8>(), len) };
	if bytes.is_ascii() {
		return bytes.iter().map(|&byte| u16::from(byte)).collect();
	}
	let text = str::from_utf8(bytes).unwrap_or_default();
	text.encode_utf16().collect()
}

fn options(flags: u32) -> ParserOptions {
	let flag = |bit: u32| flags & (1 << bit) != 0;
	ParserOptions {
		tokenizer: TokenizerOptions {
			xml_mode: flag(0),
			decode_entities: flag(1),
			recognize_self_closing: flag(2),
		},
		html_mode: flag(3),
		lower_case_tag_names: flag(4),
		recognize_self_closing: flag(5),
		recognize_cdata: flag(6),
		scripting_enabled: flag(7),
		starting_foreign_context: match (flags >> 8) & 3 {
			1 => ForeignContext::Svg,
			2 => ForeignContext::MathML,
			_ => ForeignContext::None,
		},
	}
}

/// # Safety
/// `parser` is a pointer [`html_new`] returned and [`html_free`] hasn't freed.
unsafe fn parser<'a>(parser: *mut HtmlParser) -> &'a mut HtmlParser {
	// SAFETY: per the above.
	unsafe { &mut *parser }
}

#[unsafe(no_mangle)]
pub extern "C" fn html_new(flags: u32) -> *mut HtmlParser {
	let mut parser = Box::new(HtmlParser {
		header: Header::new(),
		parser: Parser::new(options(flags)),
	});
	parser.sync();
	Box::into_raw(parser)
}

/// # Safety
/// See [`parser`]; it can't be used after this.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_free(p: *mut HtmlParser) {
	// SAFETY: see above.
	drop(unsafe { Box::from_raw(p) });
}

/// Write the chunk in the scratch buffer. Returns 1 if it went to the
/// tokenizer, which then wants [`html_step`] until that returns 1.
///
/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_write(p: *mut HtmlParser, mode: u32, len: u32) -> u32 {
	let p = unsafe { parser(p) };
	let parse = p.parser.write(take_input(mode, len));
	p.sync();
	u32::from(parse)
}

/// Returns 1 once the tokenizer has reached the end of its buffer. The
/// header has the events to deliver either way.
///
/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_step(p: *mut HtmlParser) -> u32 {
	let p = unsafe { parser(p) };
	let done = p.parser.step();
	p.sync();
	u32::from(done)
}

/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_end(p: *mut HtmlParser) {
	let p = unsafe { parser(p) };
	p.parser.end();
	p.sync();
}

/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_pause(p: *mut HtmlParser) {
	unsafe { parser(p) }.parser.pause();
}

/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_resume(p: *mut HtmlParser) -> u32 {
	u32::from(unsafe { parser(p) }.parser.resume())
}

/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_resume_next(p: *mut HtmlParser) -> u32 {
	u32::from(unsafe { parser(p) }.parser.resume_next())
}

/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_running(p: *mut HtmlParser) -> u32 {
	u32::from(unsafe { parser(p) }.parser.running())
}

/// # Safety
/// See [`parser`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn html_reset(p: *mut HtmlParser) {
	let p = unsafe { parser(p) };
	p.parser.reset();
	p.sync();
}

/// The tokenizer alone, recording its callbacks, for upstream's tokenizer
/// spec. The header's indices are unused.
#[cfg(feature = "debug")]
mod tokenizer {
	use html::{recorder::Recorder, tokenizer::Tokenizer};

	use super::{Header, options, take_input};

	#[repr(C)]
	pub struct HtmlTokenizer {
		header: Header,
		tokenizer: Tokenizer,
		recorder: Recorder,
	}

	impl HtmlTokenizer {
		fn sync(&mut self) {
			self.header.events_ptr = self.recorder.events.as_ptr() as u32;
			self.header.events_len = self.recorder.events.len() as u32;
		}
	}

	unsafe fn tokenizer<'a>(p: *mut HtmlTokenizer) -> &'a mut HtmlTokenizer {
		// SAFETY: a pointer html_tok_new returned, not yet freed.
		unsafe { &mut *p }
	}

	#[unsafe(no_mangle)]
	pub extern "C" fn html_tok_new(flags: u32) -> *mut HtmlTokenizer {
		let mut p = Box::new(HtmlTokenizer {
			header: Header::new(),
			tokenizer: Tokenizer::new(options(flags).tokenizer),
			recorder: Recorder::default(),
		});
		p.sync();
		Box::into_raw(p)
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_free(p: *mut HtmlTokenizer) {
		drop(unsafe { Box::from_raw(p) });
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_write(p: *mut HtmlTokenizer, mode: u32, len: u32) {
		unsafe { tokenizer(p) }.tokenizer.write(take_input(mode, len));
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_step(p: *mut HtmlTokenizer) -> u32 {
		let p = unsafe { tokenizer(p) };
		p.recorder.events.clear();
		let done = p.tokenizer.parse_step(&mut p.recorder);
		p.sync();
		u32::from(done)
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_end(p: *mut HtmlTokenizer) {
		let p = unsafe { tokenizer(p) };
		p.recorder.events.clear();
		p.tokenizer.end(&mut p.recorder);
		p.sync();
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_pause(p: *mut HtmlTokenizer) {
		unsafe { tokenizer(p) }.tokenizer.pause();
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_resume(p: *mut HtmlTokenizer) -> u32 {
		u32::from(unsafe { tokenizer(p) }.tokenizer.resume())
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_running(p: *mut HtmlTokenizer) -> u32 {
		u32::from(unsafe { tokenizer(p) }.tokenizer.running)
	}

	#[unsafe(no_mangle)]
	pub unsafe extern "C" fn html_tok_reset(p: *mut HtmlTokenizer) {
		unsafe { tokenizer(p) }.tokenizer.reset();
	}
}
