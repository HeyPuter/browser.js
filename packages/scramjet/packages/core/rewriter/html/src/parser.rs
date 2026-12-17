//! The parser, ported from `src/shared/htmlparser/Parser.ts` (htmlparser2
//! 12.0.0 with scramjet's changes).
//!
//! It is split down the middle. Everything that decides structure - the open
//! element stack, implied closes, the foreign-content stack, tag name casing
//! and adjustment, start and end indices - is here, line for line. Everything
//! that only builds a string or calls a handler stays in JS (`Parser.ts`):
//! the parser writes an [`op`] into [`ParserState::events`] wherever
//! upstream's would call a handler or touch a string the handler gets, and the
//! JS side replays them. Strings never cross: an event names the range of
//! input it covers, and JS slices its own copy of the input.
//!
//! The JS side mirrors the open element stack as strings, pushing where an
//! [`op::OPEN_TAG_NAME`] says the name was pushed and shifting on
//! [`op::POP`], so it can hand closed elements' names to the handler.

use std::{collections::VecDeque, rc::Rc};

use crate::{
	lower::{may_change, to_lower_js},
	tags::{
		ATOM_IMG, ATOM_P, Name, Tag, atom_name, is_foreign_context_element,
		is_html_integration_element, is_void, open_implies_close, svg_adjustment,
	},
	tokenizer::{Callbacks, QuoteType, Tokenizer, TokenizerOptions},
};

/// What the JS side is asked to do. Every event is `[op, startIndex,
/// endIndex, ...operands]`: the parser's indices as the handler should see
/// them, then a fixed number of operands per op.
pub mod op {
	/// `start, end`: `ontext(slice)`.
	pub const TEXT: i32 = 0;
	/// `codepoint`: `ontext(String.fromCodePoint(codepoint))`.
	pub const TEXT_ENTITY: i32 = 1;
	/// `kind, start, end, atom, pushed`: the name (see [`super::name_kind`])
	/// becomes the open tag's, is pushed onto the mirrored stack if `pushed`,
	/// and goes to `onopentagname`.
	pub const OPEN_TAG_NAME: i32 = 2;
	/// The open tag is a second `<form>` and is dropped: its name becomes "".
	pub const CLEAR_TAG_NAME: i32 = 3;
	/// `implied, void`: `onopentag` with the collected attributes, and the
	/// implied `onclosetag` of a void element.
	pub const END_OPEN_TAG: i32 = 4;
	/// `implied`: shift the mirrored stack, `onclosetag(name, implied)`.
	pub const POP: i32 = 5;
	/// A `</br>`, which is an implied `<br>`.
	pub const IMPLIED_BR: i32 = 6;
	/// `start, end`: the name of the attribute being read.
	pub const ATTRIB_NAME: i32 = 7;
	/// `start, end`: more of the attribute's value.
	pub const ATTRIB_DATA: i32 = 8;
	/// `codepoint`: more of the attribute's value.
	pub const ATTRIB_ENTITY: i32 = 9;
	/// `quote`: the attribute is complete (`onattribute`).
	pub const ATTRIB_END: i32 = 10;
	/// `start, end`: a `<!...>` declaration.
	pub const DECLARATION: i32 = 11;
	/// `start, end`: a `<?...>` processing instruction.
	pub const PROCESSING_INSTRUCTION: i32 = 12;
	/// `start, end`: a comment's text.
	pub const COMMENT: i32 = 13;
	/// `start, end, as`: a CDATA section's text, delivered as CDATA
	/// ([`super::cdata_as::CDATA`]), text or a comment.
	pub const CDATA: i32 = 14;
	/// `onend`, after closing every element still on the mirrored stack. The
	/// last event of a parse: nothing changes the indices after it.
	pub const END: i32 = 15;
	/// `start, end`: a closing tag's name was read. Upstream's `getSlice`
	/// drops the input buffers before what it reads, and what a slice that
	/// starts outside the buffers returns depends on which are left (the
	/// trailing text after an unterminated XML end tag is `getSlice(-1, …)`).
	/// The JS side doesn't need the name, but drops the same buffers.
	pub const CLOSE_TAG_NAME: i32 = 16;
}

/// How the JS side gets an [`op::OPEN_TAG_NAME`]'s name.
pub mod name_kind {
	/// The input from `start` to `end`, as written.
	pub const RAW: i32 = 0;
	/// The input from `start` to `end`, through `toLowerCase`.
	pub const LOWERED: i32 = 1;
	/// The constant at index `atom` of [`crate::tags::ATOMS`], adjusted from
	/// the name read from `start` to `end` (see [`super::op::CLOSE_TAG_NAME`]
	/// for why that matters).
	pub const ADJUSTED: i32 = 2;
	/// The constant at index `atom`, which nothing was read for.
	pub const ATOM: i32 = 3;
}

/// How an [`op::CDATA`] is delivered.
pub mod cdata_as {
	/// `oncdatastart`, `ontext`, `oncdataend`.
	pub const CDATA: i32 = 0;
	/// `ontext` (CDATA in foreign content).
	pub const TEXT: i32 = 1;
	/// `oncomment("[CDATA[" + text + "]]")`.
	pub const COMMENT: i32 = 2;
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ForeignContext {
	None,
	Svg,
	MathML,
}

/// The parser's options, resolved by the JS side exactly as upstream's
/// constructor resolves them (`??` defaults, truthiness).
#[derive(Clone, Copy)]
pub struct ParserOptions {
	pub tokenizer: TokenizerOptions,
	/// We are parsing HTML. Inverse of the `xmlMode` option.
	pub html_mode: bool,
	pub lower_case_tag_names: bool,
	pub recognize_self_closing: bool,
	pub recognize_cdata: bool,
	pub scripting_enabled: bool,
	pub starting_foreign_context: ForeignContext,
}

/// An open tag's name as the JS side reads it: `[kind, start, end, atom]`.
#[derive(Clone, Copy)]
struct NameRef(i32, i32, i32, i32);

impl NameRef {
	/// `atom`, in place of the name read from `self`.
	fn adjusted(self, atom: u8) -> Self {
		NameRef(name_kind::ADJUSTED, self.1, self.2, i32::from(atom))
	}

	/// `atom`, read from nowhere.
	fn atom(atom: u8) -> Self {
		NameRef(name_kind::ATOM, 0, 0, i32::from(atom))
	}
}

/// Incremental parser implementation.
pub struct Parser {
	tokenizer: Tokenizer,
	pub state: ParserState,
}

/// Everything of the parser's but the tokenizer, which drives it.
pub struct ParserState {
	/// The start index of the last event.
	pub start_index: i32,
	/// The end index of the last event.
	pub end_index: i32,
	/// Store the start index of the current open tag,
	/// so we can update the start index for attributes.
	open_tag_start: i32,

	/// `""` upstream is `None`.
	tagname: Option<Name>,
	/// The open elements, innermost last (upstream's is innermost first).
	stack: Vec<Name>,
	/// Innermost last, like `stack`.
	foreign_context: Vec<ForeignContext>,
	options: ParserOptions,

	buffers: VecDeque<Rc<[u16]>>,
	buffer_offset: i32,
	/// The index of the last written buffer. Used when resuming after a `pause()`.
	write_index: i32,

	/// The events for the JS side, as `i32`s.
	pub events: Vec<i32>,
	/// Whether `events` holds one that may call a handler - which may pause
	/// the parser, so the tokenizer stops to have it delivered.
	calls_handler: bool,

	slice: Vec<u16>,
	lowered: Vec<u16>,
}

impl Parser {
	pub fn new(options: ParserOptions) -> Self {
		Self {
			tokenizer: Tokenizer::new(options.tokenizer),
			state: ParserState {
				start_index: 0,
				end_index: 0,
				open_tag_start: 0,
				tagname: None,
				stack: Vec::new(),
				foreign_context: vec![options.starting_foreign_context],
				options,
				buffers: VecDeque::new(),
				buffer_offset: 0,
				write_index: 0,
				events: Vec::new(),
				calls_handler: false,
				slice: Vec::new(),
				lowered: Vec::new(),
			},
		}
	}

	/// Resets the parser to a blank state, ready to parse a new HTML document
	pub fn reset(&mut self) {
		let state = &mut self.state;
		self.tokenizer.reset();
		state.tagname = None;
		state.stack.clear();
		state.start_index = 0;
		state.end_index = 0;
		state.buffers.clear();
		state.foreign_context.clear();
		state
			.foreign_context
			.push(state.options.starting_foreign_context);
		state.buffer_offset = 0;
		state.write_index = 0;
		state.events.clear();
		state.calls_handler = false;
	}

	pub fn running(&self) -> bool {
		self.tokenizer.running
	}

	/// Upstream's `write`, up to the parse: keep `chunk`, and hand it to the
	/// tokenizer if it is running. Returns whether it did, in which case
	/// [`Self::step`] until it returns true.
	pub fn write(&mut self, chunk: Rc<[u16]>) -> bool {
		self.state.buffers.push_back(chunk.clone());
		if self.tokenizer.running {
			self.tokenizer.write(chunk);
			self.state.write_index += 1;
			return true;
		}
		false
	}

	/// Run the tokenizer until it has events, or to the end of its buffer.
	/// Returns whether it reached the end. Either way, `events` is what to
	/// deliver now.
	pub fn step(&mut self) -> bool {
		self.state.events.clear();
		self.state.calls_handler = false;
		self.tokenizer.parse_step(&mut self.state)
	}

	/// The tokenizer's `end()`, whose events are in `events` after.
	pub fn end(&mut self) {
		self.state.events.clear();
		self.state.calls_handler = false;
		self.tokenizer.end(&mut self.state);
	}

	pub fn pause(&mut self) {
		self.tokenizer.pause();
	}

	/// The tokenizer's `resume()`; when it returns true, [`Self::step`] until
	/// that returns true.
	pub fn resume(&mut self) -> bool {
		self.tokenizer.resume()
	}

	/// One round of the loop in upstream's `resume`: if the tokenizer is
	/// running and a buffer written while it was paused remains, write that.
	/// Returns whether it did, in which case [`Self::step`] until it returns
	/// true.
	pub fn resume_next(&mut self) -> bool {
		let state = &mut self.state;
		if self.tokenizer.running && (state.write_index as usize) < state.buffers.len() {
			let chunk = state.buffers[state.write_index as usize].clone();
			state.write_index += 1;
			self.tokenizer.write(chunk);
			return true;
		}
		false
	}
}

impl ParserState {
	/// Queue an event, with the indices the handler would see right now.
	#[inline]
	fn emit(&mut self, op: i32, operands: &[i32]) {
		self.events.push(op);
		self.events.push(self.start_index);
		self.events.push(self.end_index);
		self.events.extend_from_slice(operands);
		self.calls_handler |= !matches!(
			op,
			op::ATTRIB_NAME |
				op::ATTRIB_DATA |
				op::ATTRIB_ENTITY |
				op::CLEAR_TAG_NAME |
				op::CLOSE_TAG_NAME
		);
	}

	/// Checks if the current tag is a void element.
	fn is_void_element(&self, name: &Name) -> bool {
		self.options.html_mode && is_void(name.tag)
	}

	/// Read a tag name from the buffer.
	///
	/// When `lowerCaseTagNames` is enabled (the default in HTML mode), the name
	/// is lowercased and may be adjusted for SVG casing or the `image` → `img`
	/// alias.
	fn read_tag_name(&mut self, start: i32, end_index: i32) -> (Name, NameRef) {
		self.get_slice(start, end_index);
		let lower = self.options.lower_case_tag_names && may_change(&self.slice);
		let slice = NameRef(
			if lower {
				name_kind::LOWERED
			} else {
				name_kind::RAW
			},
			start,
			end_index,
			0,
		);
		let name: &[u16] = if lower {
			self.lowered.clear();
			to_lower_js(&self.slice, &mut self.lowered);
			&self.lowered
		} else {
			&self.slice
		};

		if !(self.options.lower_case_tag_names && self.options.html_mode) {
			return (Name::new(name), slice);
		}

		if self.foreign_context.last() == Some(&ForeignContext::Svg) {
			return match svg_adjustment(name) {
				Some(atom) => (atom_name(atom), slice.adjusted(atom)),
				None => (Name::new(name), slice),
			};
		}

		/*
		 * Closing tags for SVG elements inside HTML integration points
		 * (e.g. </foreignObject> while inside its own content) need case
		 * adjustment so the name matches what was pushed to the stack.
		 * `foreignContext.length > 1` means a foreign ancestor exists —
		 * the base [None] entry plus at least one pushed context.
		 */
		if self.foreign_context.len() > 1 &&
			let Some(atom) = svg_adjustment(name)
		{
			let adjusted = atom_name(atom);
			if self.stack.contains(&adjusted) {
				return (adjusted, slice.adjusted(atom));
			}
		}

		let name = Name::new(name);
		if !self.is_in_foreign_context() && name.tag == Tag::Image {
			return (Name::known(Tag::Img), slice.adjusted(ATOM_IMG));
		}

		(name, slice)
	}

	fn emit_open_tag(&mut self, name: Name, name_ref: NameRef) {
		self.open_tag_start = self.start_index;

		/*
		 * The spec ignores a second <form> when one is already open.
		 * Setting tagname to "" suppresses all downstream effects: attribs
		 * stays null so endOpenTag is a no-op, and closeCurrentTag can't
		 * match "" on the stack.
		 */
		if self.options.html_mode &&
			name.tag == Tag::Form &&
			self.stack.iter().any(|open| open.tag == Tag::Form)
		{
			self.tagname = None;
			self.emit(op::CLEAR_TAG_NAME, &[]);
			return;
		}

		if self.options.html_mode {
			while let Some(open) = self.stack.last() &&
				open_implies_close(name.tag, open.tag)
			{
				self.pop_element(true);
			}
		}
		let pushed = !self.is_void_element(&name);
		if pushed {
			if self.options.html_mode {
				if name.tag == Tag::Svg {
					self.foreign_context.push(ForeignContext::Svg);
				} else if name.tag == Tag::Math {
					self.foreign_context.push(ForeignContext::MathML);
				} else if is_html_integration_element(name.tag) {
					self.foreign_context.push(ForeignContext::None);
				}
			}
			self.stack.push(name.clone());
		}
		self.tagname = Some(name);
		self.emit(
			op::OPEN_TAG_NAME,
			&[name_ref.0, name_ref.1, name_ref.2, name_ref.3, i32::from(pushed)],
		);
	}

	fn end_open_tag(&mut self, is_implied: bool) {
		self.start_index = self.open_tag_start;

		// The JS side has attributes to hand over (or a void element to
		// close) only while there is a tag name.
		if let Some(tagname) = &self.tagname {
			let is_void = self.is_void_element(tagname);
			self.emit(op::END_OPEN_TAG, &[i32::from(is_implied), i32::from(is_void)]);
		}

		self.tagname = None;
	}

	/// Pop the top element off the stack, emit a close event, and maintain
	/// the foreign context stack.
	fn pop_element(&mut self, implied: bool) {
		let Some(element) = self.stack.pop() else {
			return;
		};
		if self.options.html_mode &&
			(is_foreign_context_element(element.tag) || is_html_integration_element(element.tag))
		{
			self.foreign_context.pop();
		}
		self.emit(op::POP, &[i32::from(implied)]);
	}

	fn close_current_tag(&mut self, is_open_implied: bool) {
		let name = self.tagname.clone();
		self.end_open_tag(is_open_implied);

		// Self-closing tags will be on the top of the stack
		if name.is_some() && self.stack.last() == name.as_ref() {
			self.pop_element(!is_open_implied);
		}
	}

	fn get_slice(&mut self, start: i32, end: i32) {
		self.slice.clear();
		if start == end {
			return;
		}

		while start - self.buffer_offset >= self.buffers[0].len() as i32 {
			self.shift_buffer();
		}

		let from = (start - self.buffer_offset).max(0) as usize;
		let buffer = &self.buffers[0];
		let to = ((end - self.buffer_offset).max(0) as usize).min(buffer.len());
		if from < to {
			self.slice.extend_from_slice(&buffer[from..to]);
		}

		while end - self.buffer_offset > self.buffers[0].len() as i32 {
			self.shift_buffer();
			let buffer = &self.buffers[0];
			let to = ((end - self.buffer_offset) as usize).min(buffer.len());
			self.slice.extend_from_slice(&buffer[..to]);
		}
	}

	fn shift_buffer(&mut self) {
		self.buffer_offset += self.buffers[0].len() as i32;
		self.write_index -= 1;
		self.buffers.pop_front();
	}
}

impl Callbacks for ParserState {
	fn ontext(&mut self, start: i32, end_index: i32) {
		self.end_index = end_index - 1;
		self.emit(op::TEXT, &[start, end_index]);
		self.start_index = end_index;
	}

	fn ontextentity(&mut self, cp: u32, end_index: i32) {
		self.end_index = end_index - 1;
		self.emit(op::TEXT_ENTITY, &[cp as i32]);
		self.start_index = end_index;
	}

	fn is_in_foreign_context(&self) -> bool {
		self.foreign_context.last() != Some(&ForeignContext::None)
	}

	fn is_scripting_enabled(&self) -> bool {
		self.options.scripting_enabled
	}

	fn has_events(&self) -> bool {
		self.calls_handler
	}

	fn onopentagname(&mut self, start: i32, end_index: i32) {
		self.end_index = end_index;
		let (name, name_ref) = self.read_tag_name(start, end_index);
		self.emit_open_tag(name, name_ref);
	}

	fn onopentagend(&mut self, end_index: i32) {
		self.end_index = end_index;
		self.end_open_tag(false);

		// Set `startIndex` for next node
		self.start_index = end_index + 1;
	}

	fn onclosetag(&mut self, start: i32, end_index: i32) {
		self.end_index = end_index;
		let (name, _) = self.read_tag_name(start, end_index);
		self.emit(op::CLOSE_TAG_NAME, &[start, end_index]);

		/*
		 * Scramjet: HTML end tags for <p> and <br> break out of foreign
		 * content, per the foreign-content parsing rules in the HTML Standard.
		 */
		if self.options.html_mode &&
			self.is_in_foreign_context() &&
			(name.tag == Tag::P || name.tag == Tag::Br)
		{
			while !self.stack.is_empty() && self.is_in_foreign_context() {
				self.pop_element(true);
			}
		}

		if !self.is_void_element(&name) {
			if let Some(found) = self.stack.iter().rposition(|open| *open == name) {
				let pos = self.stack.len() - 1 - found;
				for _ in 0..pos {
					self.pop_element(true);
				}
				self.pop_element(false);
			} else if self.options.html_mode && name.tag == Tag::P {
				// Implicit open before close
				self.emit_open_tag(Name::known(Tag::P), NameRef::atom(ATOM_P));
				self.close_current_tag(true);
			}
		} else if self.options.html_mode && name.tag == Tag::Br {
			// We can't use `emitOpenTag` for implicit open, as `br` would be implicitly closed.
			self.emit(op::IMPLIED_BR, &[]);
		}

		// Set `startIndex` for next node
		self.start_index = end_index + 1;
	}

	fn onselfclosingtag(&mut self, end_index: i32) {
		self.end_index = end_index;
		if self.options.recognize_self_closing || self.is_in_foreign_context() {
			self.close_current_tag(false);

			// Set `startIndex` for next node
			self.start_index = end_index + 1;
		} else {
			// Ignore the fact that the tag is self-closing.
			self.onopentagend(end_index);
		}
	}

	fn onattribname(&mut self, start: i32, end_index: i32) {
		self.start_index = start;
		self.emit(op::ATTRIB_NAME, &[start, end_index]);
	}

	fn onattribdata(&mut self, start: i32, end_index: i32) {
		self.emit(op::ATTRIB_DATA, &[start, end_index]);
	}

	fn onattribentity(&mut self, cp: u32) {
		self.emit(op::ATTRIB_ENTITY, &[cp as i32]);
	}

	fn onattribend(&mut self, quote: QuoteType, end_index: i32) {
		self.end_index = end_index;
		self.emit(op::ATTRIB_END, &[quote as i32]);
	}

	fn ondeclaration(&mut self, start: i32, end_index: i32) {
		self.end_index = end_index;
		self.emit(op::DECLARATION, &[start, end_index]);

		// Set `startIndex` for next node
		self.start_index = end_index + 1;
	}

	fn onprocessinginstruction(&mut self, start: i32, end_index: i32) {
		self.end_index = end_index;
		self.emit(op::PROCESSING_INSTRUCTION, &[start, end_index]);

		// Set `startIndex` for next node
		self.start_index = end_index + 1;
	}

	fn oncomment(&mut self, start: i32, end_index: i32, offset: i32) {
		self.end_index = end_index;
		self.emit(op::COMMENT, &[start, end_index - offset]);

		// Set `startIndex` for next node
		self.start_index = end_index + 1;
	}

	fn oncdata(&mut self, start: i32, end_index: i32, offset: i32) {
		self.end_index = end_index;
		let delivered_as = if !self.options.html_mode || self.options.recognize_cdata {
			cdata_as::CDATA
		} else if self.is_in_foreign_context() {
			cdata_as::TEXT
		} else {
			cdata_as::COMMENT
		};
		self.emit(op::CDATA, &[start, end_index - offset, delivered_as]);

		// Set `startIndex` for next node
		self.start_index = end_index + 1;
	}

	fn onend(&mut self) {
		// Whether to set the end index for all remaining tags depends on the
		// handler having an `onclosetag` right now, so the JS side does it.
		// Nothing follows this event, so its indices are the parser's last.
		self.emit(op::END, &[]);
	}
}
