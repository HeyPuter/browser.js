//! The tokenizer, ported line by line from `src/shared/htmlparser/Tokenizer.ts`
//! (htmlparser2 12.0.0 with scramjet's changes).
//!
//! It reads UTF-16 code units, so every index it reports is the index of the
//! same character in the JS string it was given.
//!
//! Where it departs from upstream:
//!
//! - The callbacks are passed to each call rather than stored, and the
//!   current chunk is an `Rc` the parser also holds, so neither side has to
//!   borrow the other.
//! - `parse` is [`Tokenizer::parse_step`]: it returns after any character that
//!   made the callbacks queue an event, and picks up where it left off when
//!   called again. The JS side delivers the events in between, so a handler
//!   that calls `pause()` stops the tokenizer at exactly the character
//!   upstream's would stop at.
//! - The states that ignore most characters (text, attribute values, tag and
//!   attribute names, RCDATA) skip a run of ignored characters in one scan
//!   rather than going round the dispatch loop for each.

use std::rc::Rc;

use crate::decode::{
	DecodingMode, Emitted, EntityDecoder, HTML_DECODE_TREE, XML_DECODE_TREE,
};

mod char_codes {
	pub const TAB: u16 = 0x9; // "\t"
	pub const NEW_LINE: u16 = 0xa; // "\n"
	pub const FORM_FEED: u16 = 0xc; // "\f"
	pub const CARRIAGE_RETURN: u16 = 0xd; // "\r"
	pub const SPACE: u16 = 0x20; // " "
	pub const EXCLAMATION_MARK: u16 = 0x21; // "!"
	pub const AMP: u16 = 0x26; // "&"
	pub const SINGLE_QUOTE: u16 = 0x27; // "'"
	pub const DOUBLE_QUOTE: u16 = 0x22; // '"'
	pub const DASH: u16 = 0x2d; // "-"
	pub const SLASH: u16 = 0x2f; // "/"
	pub const LT: u16 = 0x3c; // "<"
	pub const EQ: u16 = 0x3d; // "="
	pub const GT: u16 = 0x3e; // ">"
	pub const QUESTIONMARK: u16 = 0x3f; // "?"
	pub const UPPER_A: u16 = 0x41; // "A"
	pub const LOWER_A: u16 = 0x61; // "a"
	pub const UPPER_Z: u16 = 0x5a; // "Z"
	pub const LOWER_Z: u16 = 0x7a; // "z"
	pub const OPENING_SQUARE_BRACKET: u16 = 0x5b; // "["
}
use char_codes::*;

/// All the states the tokenizer can be in.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum State {
	Text = 1,
	BeforeTagName, // After <
	InTagName,
	InSelfClosingTag,
	BeforeClosingTagName,
	InClosingTagName,
	AfterClosingTagName,

	// Attributes
	BeforeAttributeName,
	InAttributeName,
	AfterAttributeName,
	BeforeAttributeValue,
	InAttributeValueDq, // "
	InAttributeValueSq, // '
	InAttributeValueNq,

	// Declarations
	BeforeDeclaration, // !
	InDeclaration,

	// Processing instructions
	InProcessingInstruction, // ?

	// Comments & CDATA
	BeforeComment,
	CDATASequence,
	DeclarationSequence,
	InSpecialComment,
	InCommentLike,

	// Special tags
	SpecialStartSequence,
	InSpecialTag,
	InPlainText,

	InEntity,
}

#[inline]
fn is_whitespace(c: u16) -> bool {
	c == SPACE || c == NEW_LINE || c == TAB || c == FORM_FEED || c == CARRIAGE_RETURN
}

#[inline]
fn is_end_of_tag_section(c: u16) -> bool {
	c == SLASH || c == GT || is_whitespace(c)
}

#[inline]
fn is_ascii_alpha(c: u16) -> bool {
	(LOWER_A..=LOWER_Z).contains(&c) || (UPPER_A..=UPPER_Z).contains(&c)
}

/// Quote style used for parsed attributes.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum QuoteType {
	NoValue = 0,
	Unquoted = 1,
	Single = 2,
	Double = 3,
}

/// Low-level tokenizer callback interface.
pub trait Callbacks {
	fn onattribdata(&mut self, start: i32, end_index: i32);
	fn onattribentity(&mut self, codepoint: u32);
	fn onattribend(&mut self, quote: QuoteType, end_index: i32);
	fn onattribname(&mut self, start: i32, end_index: i32);
	fn oncdata(&mut self, start: i32, end_index: i32, end_offset: i32);
	fn onclosetag(&mut self, start: i32, end_index: i32);
	fn oncomment(&mut self, start: i32, end_index: i32, end_offset: i32);
	fn ondeclaration(&mut self, start: i32, end_index: i32);
	fn onend(&mut self);
	fn onopentagend(&mut self, end_index: i32);
	fn onopentagname(&mut self, start: i32, end_index: i32);
	fn onprocessinginstruction(&mut self, start: i32, end_index: i32);
	fn onselfclosingtag(&mut self, end_index: i32);
	fn ontext(&mut self, start: i32, end_index: i32);
	fn ontextentity(&mut self, codepoint: u32, end_index: i32);
	fn is_in_foreign_context(&self) -> bool;
	fn is_scripting_enabled(&self) -> bool;
	/// Whether the callbacks so far have left anything for the JS side to
	/// deliver. [`Tokenizer::parse_step`] returns as soon as they have.
	fn has_events(&self) -> bool;
}

/// Sequences used to match longer strings.
///
/// We don't have `Script`, `Style`, or `Title` here. Instead, we re-use the *End
/// sequences with an increased offset.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Sequence {
	Empty,
	Cdata,
	CdataEnd,
	CommentEnd,
	Doctype,
	IframeEnd,
	NoembedEnd,
	NoscriptEnd,
	NoframesEnd,
	Plaintext,
	ScriptEnd,
	StyleEnd,
	TitleEnd,
	TextareaEnd,
	XmpEnd,
}

impl Sequence {
	const fn bytes(self) -> &'static [u8] {
		match self {
			Sequence::Empty => b"",
			Sequence::Cdata => b"CDATA[",
			Sequence::CdataEnd => b"]]>",
			Sequence::CommentEnd => b"--!>",
			Sequence::Doctype => b"doctype",
			Sequence::IframeEnd => b"</iframe",
			Sequence::NoembedEnd => b"</noembed",
			Sequence::NoscriptEnd => b"</noscript",
			Sequence::NoframesEnd => b"</noframes",
			Sequence::Plaintext => b"</plaintext",
			Sequence::ScriptEnd => b"</script",
			Sequence::StyleEnd => b"</style",
			Sequence::TitleEnd => b"</title",
			Sequence::TextareaEnd => b"</textarea",
			Sequence::XmpEnd => b"</xmp",
		}
	}

	#[inline]
	fn len(self) -> i32 {
		self.bytes().len() as i32
	}

	/// `sequence[index]`. Out of range is `undefined` upstream, equal to no
	/// character; `u32::MAX` isn't a code unit either.
	#[inline]
	fn at(self, index: i32) -> u32 {
		usize::try_from(index)
			.ok()
			.and_then(|index| self.bytes().get(index))
			.map_or(u32::MAX, |byte| u32::from(*byte))
	}
}

/// Maps the first lowercase character of an HTML tag name to the sequence
/// used for special-tag detection.  All sequences share a common layout
/// where index 2 is the first tag-name character, so matching always
/// continues from offset 3.
fn special_start_sequence(lower: u16) -> Option<Sequence> {
	match lower {
		0x69 => Some(Sequence::IframeEnd),  // i
		0x6e => Some(Sequence::NoembedEnd), // n
		0x70 => Some(Sequence::Plaintext),  // p
		0x73 => Some(Sequence::ScriptEnd),  // s
		0x74 => Some(Sequence::TitleEnd),   // t
		0x78 => Some(Sequence::XmpEnd),     // x
		_ => None,
	}
}

/// The options the tokenizer reads, already resolved the way upstream's
/// destructuring defaults resolve them.
#[derive(Clone, Copy)]
pub struct TokenizerOptions {
	pub xml_mode: bool,
	pub decode_entities: bool,
	pub recognize_self_closing: bool,
}

/// Tokenizer implementation used by `Parser`.
pub struct Tokenizer {
	/// The current state the tokenizer is in.
	state: State,
	/// The read buffer.
	buffer: Rc<[u16]>,
	/// The beginning of the section that is currently being read.
	section_start: i32,
	/// The index within the buffer that we are currently looking at.
	index: i32,
	/// The start of the last entity.
	entity_start: i32,
	/// Some behavior, eg. when decoding entities, is done while we are in another state. This keeps track of the other state type.
	base_state: State,
	/// For special parsing behavior inside of script and style tags.
	is_special: bool,
	/// Indicates whether the tokenizer has been paused.
	pub running: bool,
	/// The offset of the current buffer.
	offset: i32,

	xml_mode: bool,
	decode_entities: bool,
	recognize_self_closing: bool,
	entity_decoder: EntityDecoder,

	current_sequence: Sequence,
	sequence_index: i32,
}

impl Tokenizer {
	pub fn new(options: TokenizerOptions) -> Self {
		Self {
			state: State::Text,
			buffer: Rc::from([]),
			section_start: 0,
			index: 0,
			entity_start: 0,
			base_state: State::Text,
			is_special: false,
			running: true,
			offset: 0,
			xml_mode: options.xml_mode,
			decode_entities: options.decode_entities,
			recognize_self_closing: options.recognize_self_closing,
			entity_decoder: EntityDecoder::new(if options.xml_mode {
				&XML_DECODE_TREE
			} else {
				&HTML_DECODE_TREE
			}),
			current_sequence: Sequence::Empty,
			sequence_index: 0,
		}
	}

	pub fn reset(&mut self) {
		self.state = State::Text;
		self.buffer = Rc::from([]);
		self.section_start = 0;
		self.index = 0;
		self.base_state = State::Text;
		self.is_special = false;
		self.current_sequence = Sequence::Empty;
		self.sequence_index = 0;
		self.running = true;
		self.offset = 0;
	}

	/// The first half of upstream's `write`: make `chunk` the buffer. The
	/// second half, `parse()`, is [`Self::parse_step`] until it returns true.
	pub fn write(&mut self, chunk: Rc<[u16]>) {
		self.offset += self.buffer.len() as i32;
		self.buffer = chunk;
	}

	pub fn end<C: Callbacks>(&mut self, cbs: &mut C) {
		if self.running {
			self.finish(cbs);
		}
	}

	pub fn pause(&mut self) {
		self.running = false;
	}

	/// The first half of upstream's `resume`; when it returns true, the
	/// second half is [`Self::parse_step`] until that returns true.
	pub fn resume(&mut self) -> bool {
		self.running = true;
		self.index < self.buffer_end()
	}

	/// `this.buffer.length + this.offset`.
	#[inline]
	fn buffer_end(&self) -> i32 {
		self.buffer.len() as i32 + self.offset
	}

	/// The current character's position in the buffer.
	#[inline]
	fn buffer_index(&self) -> usize {
		(self.index - self.offset) as usize
	}

	/// Starting at the current character, the position of the first one
	/// `stop` accepts, or `None` if the rest of the buffer has none.
	#[inline]
	fn scan(&self, stop: impl Fn(u16) -> bool) -> Option<i32> {
		let from = self.buffer_index();
		self.buffer[from..]
			.iter()
			.position(|&c| stop(c))
			.map(|found| self.index + found as i32)
	}

	/// Skip the run of characters, from the current one on, that the current
	/// state would ignore one at a time - everything `stop` doesn't accept.
	/// Returns the first one it does accept, now current, or `None` with the
	/// buffer consumed (as `fastForwardTo` leaves it).
	#[inline]
	fn skip_to(&mut self, stop: impl Fn(u16) -> bool) -> Option<u16> {
		if let Some(found) = self.scan(stop) {
			self.index = found;
			Some(self.buffer[self.buffer_index()])
		} else {
			self.index = self.buffer_end() - 1;
			None
		}
	}

	fn state_text<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == LT || (!self.decode_entities && self.fast_forward_to(LT)) {
			if self.index > self.section_start {
				cbs.ontext(self.section_start, self.index);
			}
			self.state = State::BeforeTagName;
			self.section_start = self.index;
		} else if self.decode_entities && c == AMP {
			self.start_entity();
		}
	}

	fn enter_tag_body(&mut self) {
		if self.current_sequence == Sequence::Plaintext {
			self.current_sequence = Sequence::Empty;
			self.state = State::InPlainText;
		} else if self.is_special {
			self.state = State::InSpecialTag;
			self.sequence_index = 0;
		} else {
			self.state = State::Text;
		}
	}

	/// Match the opening tag name against an HTML text-only tag sequence.
	///
	/// Some tags share an initial prefix (`script`/`style`, `title`/`textarea`,
	/// `noembed`/`noframes`), so we may switch to an alternate sequence at the
	/// first distinguishing byte.  On a successful full match we fall back to
	/// the normal tag-name state; a later `>` will enter raw-text, RCDATA, or
	/// plaintext mode based on `currentSequence` / `isSpecial`.
	fn state_special_start_sequence<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		let lower = u32::from(c | 0x20);

		// Still matching — check for an alternate sequence at branch points.
		if self.sequence_index < self.current_sequence.len() {
			if lower == self.current_sequence.at(self.sequence_index) {
				self.sequence_index += 1;
				return;
			}

			if self.sequence_index == 3 {
				if self.current_sequence == Sequence::ScriptEnd && lower == Sequence::StyleEnd.at(3) {
					self.current_sequence = Sequence::StyleEnd;
					self.sequence_index = 4;
					return;
				}

				if self.current_sequence == Sequence::TitleEnd && lower == Sequence::TextareaEnd.at(3) {
					self.current_sequence = Sequence::TextareaEnd;
					self.sequence_index = 4;
					return;
				}
			} else if self.sequence_index == 4 &&
				self.current_sequence == Sequence::NoembedEnd &&
				lower == Sequence::NoframesEnd.at(4)
			{
				self.current_sequence = Sequence::NoframesEnd;
				self.sequence_index = 5;
				return;
			} else if self.sequence_index == 4 &&
				self.current_sequence == Sequence::NoembedEnd &&
				lower == Sequence::NoscriptEnd.at(4) &&
				cbs.is_scripting_enabled()
			{
				// Scramjet: `<noscript>` is raw text when scripting is enabled.
				self.current_sequence = Sequence::NoscriptEnd;
				self.sequence_index = 5;
				return;
			}
		} else if is_end_of_tag_section(c) {
			// Full match on a valid tag boundary — keep the sequence.
			self.sequence_index = 0;
			self.state = State::InTagName;
			self.state_in_tag_name(c, cbs);
			return;
		}

		// No match — abandon special-tag detection.
		self.is_special = false;
		self.current_sequence = Sequence::Empty;
		self.sequence_index = 0;
		self.state = State::InTagName;
		self.state_in_tag_name(c, cbs);
	}

	fn state_cdata_sequence<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if u32::from(c) == Sequence::Cdata.at(self.sequence_index) {
			self.sequence_index += 1;
			if self.sequence_index == Sequence::Cdata.len() {
				self.state = State::InCommentLike;
				self.current_sequence = Sequence::CdataEnd;
				self.sequence_index = 0;
				self.section_start = self.index + 1;
			}
		} else {
			self.sequence_index = 0;
			if self.xml_mode {
				self.state = State::InDeclaration;
				self.state_in_declaration(c, cbs); // Reconsume the character
			} else {
				self.state = State::InSpecialComment;
				self.state_in_special_comment(c, cbs); // Reconsume the character
			}
		}
	}

	/// When we wait for one specific character, we can speed things up
	/// by skipping through the buffer until we find it.
	///
	/// Returns whether the character was found.
	fn fast_forward_to(&mut self, c: u16) -> bool {
		let from = self.buffer_index() + 1;
		if let Some(found) = self.buffer.get(from..).and_then(|rest| rest.iter().position(|&x| x == c)) {
			self.index += 1 + found as i32;
			return true;
		}

		/*
		 * We increment the index at the end of the `parse` loop,
		 * so set it to `buffer.length - 1` here.
		 *
		 * TODO: Refactor `parse` to increment index before calling states.
		 */
		self.index = self.buffer_end() - 1;

		false
	}

	/// Emit a comment token and return to the text state.
	///
	/// `offset` is the number of characters in the end sequence that have
	/// already been matched.
	fn emit_comment<C: Callbacks>(&mut self, offset: i32, cbs: &mut C) {
		cbs.oncomment(self.section_start, self.index, offset);
		self.sequence_index = 0;
		self.section_start = self.index + 1;
		self.state = State::Text;
	}

	/// Comments and CDATA end with `-->` and `]]>`.
	///
	/// Their common qualities are:
	/// - Their end sequences have a distinct character they start with.
	/// - That character is then repeated, so we have to check multiple repeats.
	/// - All characters but the start character of the sequence can be skipped.
	fn state_in_comment_like<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if !self.xml_mode &&
			self.current_sequence == Sequence::CommentEnd &&
			self.sequence_index <= 1 &&
			/*
			 * We're still at the very start of the comment: the only
			 * characters consumed since `<!--` are the dashes that
			 * advanced sequenceIndex (0 for `<!-->`, 1 for `<!--->`).
			 */
			self.index == self.section_start + self.sequence_index &&
			c == GT
		{
			// Abruptly closed empty HTML comment.
			self.emit_comment(self.sequence_index, cbs);
		} else if self.current_sequence == Sequence::CommentEnd && self.sequence_index == 2 && c == GT {
			// `!` is optional here, so the same sequence also accepts `-->`.
			self.emit_comment(2, cbs);
		} else if self.current_sequence == Sequence::CommentEnd &&
			self.sequence_index == self.current_sequence.len() - 1 &&
			c != GT
		{
			self.sequence_index = i32::from(c == DASH);
		} else if u32::from(c) == self.current_sequence.at(self.sequence_index) {
			self.sequence_index += 1;
			if self.sequence_index == self.current_sequence.len() {
				if self.current_sequence == Sequence::CdataEnd {
					cbs.oncdata(self.section_start, self.index, 2);
				} else {
					cbs.oncomment(self.section_start, self.index, 3);
				}

				self.sequence_index = 0;
				self.section_start = self.index + 1;
				self.state = State::Text;
			}
		} else if self.sequence_index == 0 {
			// Fast-forward to the first character of the sequence
			if self.fast_forward_to(self.current_sequence.at(0) as u16) {
				self.sequence_index = 1;
			}
		} else if u32::from(c) != self.current_sequence.at(self.sequence_index - 1) {
			// Allow long sequences, eg. --->, ]]]>
			self.sequence_index = 0;
		}
	}

	/// HTML only allows ASCII alpha characters (a-z and A-Z) at the beginning of a tag name.
	///
	/// XML allows a lot more characters here (@see https://www.w3.org/TR/REC-xml/#NT-NameStartChar).
	/// We allow anything that wouldn't end the tag.
	fn is_tag_start_char(&self, c: u16) -> bool {
		if self.xml_mode {
			!is_end_of_tag_section(c)
		} else {
			is_ascii_alpha(c)
		}
	}

	/// Scan raw-text / RCDATA content for the matching end tag.
	///
	/// For RCDATA tags (`<title>`, `<textarea>`) entities are decoded inline.
	/// For raw-text tags (`<script>`, `<style>`, etc.) we fast-forward to `<`.
	fn state_in_special_tag<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if self.sequence_index == self.current_sequence.len() {
			if is_end_of_tag_section(c) {
				let end_of_text = self.index - self.current_sequence.len();

				if self.section_start < end_of_text {
					// Spoof the index so that reported locations match up.
					let actual_index = self.index;
					self.index = end_of_text;
					cbs.ontext(self.section_start, end_of_text);
					self.index = actual_index;
				}

				self.is_special = false;
				self.section_start = end_of_text + 2; // Skip over the `</`
				self.state_in_closing_tag_name(c, cbs);
				return; // We are done; skip the rest of the function.
			}

			self.sequence_index = 0;
		}

		if u32::from(c | 0x20) == self.current_sequence.at(self.sequence_index) {
			self.sequence_index += 1;
		} else if self.sequence_index == 0 {
			if self.current_sequence == Sequence::TitleEnd || self.current_sequence == Sequence::TextareaEnd {
				// RCDATA tags have to parse entities while still looking for their end tag.
				if self.decode_entities && c == AMP {
					self.start_entity();
				}
			} else if self.fast_forward_to(LT) {
				// Outside of RCDATA tags, we can fast-forward.
				self.sequence_index = 1;
			}
		} else {
			// If we see a `<`, set the sequence index to 1; useful for eg. `<</script>`.
			self.sequence_index = i32::from(c == LT);
		}
	}

	fn state_before_tag_name<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == EXCLAMATION_MARK {
			self.state = State::BeforeDeclaration;
			self.section_start = self.index + 1;
		} else if c == QUESTIONMARK {
			if self.xml_mode {
				self.state = State::InProcessingInstruction;
				self.sequence_index = 0;
				self.section_start = self.index + 1;
			} else {
				self.state = State::InSpecialComment;
				self.section_start = self.index;
			}
		} else if self.is_tag_start_char(c) {
			self.section_start = self.index;

			let special = if self.xml_mode || cbs.is_in_foreign_context() {
				None
			} else {
				special_start_sequence(c | 0x20)
			};

			if let Some(special) = special {
				self.is_special = true;
				self.current_sequence = special;
				self.sequence_index = 3;
				self.state = State::SpecialStartSequence;
			} else {
				self.state = State::InTagName;
			}
		} else if c == SLASH {
			self.state = State::BeforeClosingTagName;
		} else {
			self.state = State::Text;
			self.state_text(c, cbs);
		}
	}

	fn state_in_tag_name<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if is_end_of_tag_section(c) {
			cbs.onopentagname(self.section_start, self.index);
			self.section_start = -1;
			self.state = State::BeforeAttributeName;
			self.state_before_attribute_name(c, cbs);
		}
	}

	fn state_before_closing_tag_name(&mut self, c: u16) {
		if is_whitespace(c) {
			if self.xml_mode {
				// Ignore
			} else {
				self.state = State::InSpecialComment;
				self.section_start = self.index;
			}
		} else if c == GT {
			self.state = State::Text;
			if !self.xml_mode {
				self.section_start = self.index + 1;
			}
		} else {
			self.state = if self.is_tag_start_char(c) {
				State::InClosingTagName
			} else {
				State::InSpecialComment
			};
			self.section_start = self.index;
		}
	}

	fn state_in_closing_tag_name<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if is_end_of_tag_section(c) {
			cbs.onclosetag(self.section_start, self.index);
			self.section_start = -1;
			self.state = State::AfterClosingTagName;
			self.state_after_closing_tag_name(c);
		}
	}

	fn state_after_closing_tag_name(&mut self, c: u16) {
		// Skip everything until ">"
		if c == GT || self.fast_forward_to(GT) {
			self.state = State::Text;
			self.section_start = self.index + 1;
		}
	}

	fn state_before_attribute_name<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == GT {
			cbs.onopentagend(self.index);
			self.enter_tag_body();
			self.section_start = self.index + 1;
		} else if c == SLASH {
			self.state = State::InSelfClosingTag;
		} else if !is_whitespace(c) {
			self.state = State::InAttributeName;
			self.section_start = self.index;
		}
	}

	/// Handle `/` before `>` in an opening tag.
	///
	/// In HTML mode, text-only tags ignore the self-closing flag and still enter
	/// their raw-text/RCDATA/plaintext state unless self-closing tags are being
	/// recognized. In XML mode, or for ordinary tags, the tokenizer returns to
	/// regular text parsing after emitting the self-closing callback.
	fn state_in_self_closing_tag<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == GT {
			cbs.onselfclosingtag(self.index);
			self.section_start = self.index + 1;

			if !self.recognize_self_closing {
				self.enter_tag_body();
				return;
			}

			self.state = State::Text;
			self.is_special = false; // Reset special state, in case of self-closing special tags
			self.current_sequence = Sequence::Empty;
		} else if !is_whitespace(c) {
			self.state = State::BeforeAttributeName;
			self.state_before_attribute_name(c, cbs);
		}
	}

	fn state_in_attribute_name<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == EQ || is_end_of_tag_section(c) {
			cbs.onattribname(self.section_start, self.index);
			self.section_start = self.index;
			self.state = State::AfterAttributeName;
			self.state_after_attribute_name(c, cbs);
		}
	}

	fn state_after_attribute_name<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == EQ {
			self.state = State::BeforeAttributeValue;
		} else if c == SLASH || c == GT {
			cbs.onattribend(QuoteType::NoValue, self.section_start);
			self.section_start = -1;
			self.state = State::BeforeAttributeName;
			self.state_before_attribute_name(c, cbs);
		} else if !is_whitespace(c) {
			cbs.onattribend(QuoteType::NoValue, self.section_start);
			self.state = State::InAttributeName;
			self.section_start = self.index;
		}
	}

	fn state_before_attribute_value<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == DOUBLE_QUOTE {
			self.state = State::InAttributeValueDq;
			self.section_start = self.index + 1;
		} else if c == SINGLE_QUOTE {
			self.state = State::InAttributeValueSq;
			self.section_start = self.index + 1;
		} else if !is_whitespace(c) {
			self.section_start = self.index;
			self.state = State::InAttributeValueNq;
			self.state_in_attribute_value_no_quotes(c, cbs); // Reconsume token
		}
	}

	fn handle_in_attribute_value<C: Callbacks>(&mut self, c: u16, quote: u16, cbs: &mut C) {
		if c == quote || (!self.decode_entities && self.fast_forward_to(quote)) {
			cbs.onattribdata(self.section_start, self.index);
			self.section_start = -1;
			cbs.onattribend(
				if quote == DOUBLE_QUOTE {
					QuoteType::Double
				} else {
					QuoteType::Single
				},
				self.index + 1,
			);
			self.state = State::BeforeAttributeName;
		} else if self.decode_entities && c == AMP {
			self.start_entity();
		}
	}

	fn state_in_attribute_value_double_quotes<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		self.handle_in_attribute_value(c, DOUBLE_QUOTE, cbs);
	}

	fn state_in_attribute_value_single_quotes<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		self.handle_in_attribute_value(c, SINGLE_QUOTE, cbs);
	}

	fn state_in_attribute_value_no_quotes<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if is_whitespace(c) || c == GT {
			cbs.onattribdata(self.section_start, self.index);
			self.section_start = -1;
			cbs.onattribend(QuoteType::Unquoted, self.index);
			self.state = State::BeforeAttributeName;
			self.state_before_attribute_name(c, cbs);
		} else if self.decode_entities && c == AMP {
			self.start_entity();
		}
	}

	/// Distinguish between CDATA, declarations, HTML comments, and HTML bogus
	/// comments after `<!`.
	///
	/// In HTML mode, only real comments and doctypes stay on declaration paths;
	/// everything else becomes a bogus comment terminated by the next `>`.
	fn state_before_declaration<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == OPENING_SQUARE_BRACKET {
			self.state = State::CDATASequence;
			self.sequence_index = 0;
		} else if self.xml_mode {
			self.state = if c == DASH {
				State::BeforeComment
			} else {
				State::InDeclaration
			};
		} else if u32::from(c | 0x20) == Sequence::Doctype.at(0) {
			self.state = State::DeclarationSequence;
			self.current_sequence = Sequence::Doctype;
			self.sequence_index = 1;
		} else if c == GT {
			cbs.oncomment(self.section_start, self.index, 0);
			self.state = State::Text;
			self.section_start = self.index + 1;
		} else if c == DASH {
			self.state = State::BeforeComment;
		} else {
			self.state = State::InSpecialComment;
		}
	}

	/// Continue matching `doctype` after `<!d`.
	///
	/// A full `doctype` match stays on the declaration path; any other name falls
	/// back to an HTML bogus comment, which matches browser behavior for
	/// non-doctype `<!...>` constructs.
	fn state_declaration_sequence<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if self.sequence_index == self.current_sequence.len() {
			self.state = State::InDeclaration;
			self.state_in_declaration(c, cbs);
		} else if u32::from(c | 0x20) == self.current_sequence.at(self.sequence_index) {
			self.sequence_index += 1;
		} else if c == GT {
			cbs.oncomment(self.section_start, self.index, 0);
			self.state = State::Text;
			self.section_start = self.index + 1;
		} else {
			self.state = State::InSpecialComment;
		}
	}

	fn state_in_declaration<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == GT || self.fast_forward_to(GT) {
			cbs.ondeclaration(self.section_start, self.index);
			self.state = State::Text;
			self.section_start = self.index + 1;
		}
	}

	/// XML processing instructions (`<?...?>`).
	///
	/// In HTML mode `<?` is routed to `InSpecialComment` instead, so this
	/// state is only reachable in XML mode.
	fn state_in_processing_instruction<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == QUESTIONMARK {
			// Remember that we just consumed `?`, so the next `>` closes the PI.
			self.sequence_index = 1;
		} else if c == GT && self.sequence_index == 1 {
			// the end is exclusive: up to the `>`, so the closing `?` is kept
			cbs.onprocessinginstruction(self.section_start, self.index);
			self.sequence_index = 0;
			self.state = State::Text;
			self.section_start = self.index + 1;
		} else {
			// Keep scanning for the next `?`, which can start a closing `?>`.
			self.sequence_index = i32::from(self.fast_forward_to(QUESTIONMARK));
		}
	}

	fn state_before_comment<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == DASH {
			self.state = State::InCommentLike;
			self.current_sequence = Sequence::CommentEnd;
			self.sequence_index = 0;
			self.section_start = self.index + 1;
		} else if self.xml_mode {
			self.state = State::InDeclaration;
		} else if c == GT {
			cbs.oncomment(self.section_start, self.index, 0);
			self.state = State::Text;
			self.section_start = self.index + 1;
		} else {
			self.state = State::InSpecialComment;
		}
	}

	fn state_in_special_comment<C: Callbacks>(&mut self, c: u16, cbs: &mut C) {
		if c == GT || self.fast_forward_to(GT) {
			cbs.oncomment(self.section_start, self.index, 0);
			self.state = State::Text;
			self.section_start = self.index + 1;
		}
	}

	fn start_entity(&mut self) {
		self.base_state = self.state;
		self.state = State::InEntity;
		self.entity_start = self.index;
		self.entity_decoder.start_entity(if self.xml_mode {
			DecodingMode::Strict
		} else if self.base_state == State::Text || self.base_state == State::InSpecialTag {
			DecodingMode::Legacy
		} else {
			DecodingMode::Attribute
		});
	}

	fn state_in_entity<C: Callbacks>(&mut self, cbs: &mut C) {
		let index_in_buffer = self.buffer_index();
		let mut emitted = Emitted::default();
		let length = self
			.entity_decoder
			.write(&self.buffer, index_in_buffer, &mut emitted);
		for &(cp, consumed) in emitted.as_slice() {
			self.emit_code_point(cp, consumed, cbs);
		}

		// If `length` is positive, we are done with the entity.
		if length >= 0 {
			self.state = self.base_state;

			if length == 0 {
				self.index -= 1;
			}
		} else {
			if self.buffer.get(index_in_buffer) == Some(&AMP) {
				self.state = self.base_state;
				self.index -= 1;
				return;
			}

			// Mark buffer as consumed.
			self.index = self.offset + self.buffer.len() as i32 - 1;
		}
	}

	/// Remove data that has already been consumed from the buffer.
	fn cleanup<C: Callbacks>(&mut self, cbs: &mut C) {
		// If we are inside of text or attributes, emit what we already have.
		if self.running && self.section_start != self.index {
			if self.state == State::Text ||
				self.state == State::InPlainText ||
				(self.state == State::InSpecialTag && self.sequence_index == 0)
			{
				cbs.ontext(self.section_start, self.index);
				self.section_start = self.index;
			} else if self.state == State::InAttributeValueDq ||
				self.state == State::InAttributeValueSq ||
				self.state == State::InAttributeValueNq
			{
				cbs.onattribdata(self.section_start, self.index);
				self.section_start = self.index;
			}
		}
	}

	#[inline]
	fn should_continue(&self) -> bool {
		self.index < self.buffer_end() && self.running
	}

	/// Iterates through the buffer, calling the function corresponding to the
	/// current state - upstream's `parse()`, a step at a time.
	///
	/// Returns false, part way through the buffer, as soon as a character has
	/// left events for the JS side; call it again once they're delivered.
	/// Returns true once the loop has ended and `cleanup()` has run.
	pub fn parse_step<C: Callbacks>(&mut self, cbs: &mut C) -> bool {
		while self.should_continue() {
			if self.index < self.offset {
				/*
				 * A legacy entity that turned out shorter than what was read
				 * (`&not` of `&notin-`) sends the index back to just after it -
				 * into an earlier chunk, if the entity was split. Upstream then
				 * reads `charCodeAt` of a negative position, `NaN`, until it
				 * is back in this chunk; and in every state an entity returns
				 * to (text, RCDATA, attribute values) `NaN` does nothing.
				 */
				self.index = self.offset;
				continue;
			}
			let mut c = self.buffer[self.buffer_index()];
			'dispatch: {
				match self.state {
					State::Text => {
						// Upstream goes round the loop once per character and
						// does nothing for anything but `<` and `&`. (Without
						// entities, `stateText` fast-forwards to `<` itself.)
						if self.decode_entities && c != LT && c != AMP {
							match self.skip_to(|c| c == LT || c == AMP) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_text(c, cbs);
					}
					State::InPlainText => {
						// Skip to end of buffer; cleanup() emits the text.
						self.index = self.buffer_end() - 1;
					}
					State::SpecialStartSequence => {
						self.state_special_start_sequence(c, cbs);
					}
					State::InSpecialTag => {
						// RCDATA with nothing matched: only the end tag's first
						// character and `&` do anything. That character is
						// matched as `(c | 0x20) === "<"`, so U+001C is one too.
						let starts_end = |c: u16| c | 0x20 == LT;
						if self.sequence_index == 0 &&
							self.decode_entities &&
							(self.current_sequence == Sequence::TitleEnd ||
								self.current_sequence == Sequence::TextareaEnd) &&
							!starts_end(c) && c != AMP
						{
							match self.skip_to(|c| starts_end(c) || c == AMP) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_in_special_tag(c, cbs);
					}
					State::CDATASequence => {
						self.state_cdata_sequence(c, cbs);
					}
					State::DeclarationSequence => {
						self.state_declaration_sequence(c, cbs);
					}
					State::InAttributeValueDq => {
						if self.decode_entities && c != DOUBLE_QUOTE && c != AMP {
							match self.skip_to(|c| c == DOUBLE_QUOTE || c == AMP) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_in_attribute_value_double_quotes(c, cbs);
					}
					State::InAttributeName => {
						if c != EQ && !is_end_of_tag_section(c) {
							match self.skip_to(|c| c == EQ || is_end_of_tag_section(c)) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_in_attribute_name(c, cbs);
					}
					State::InCommentLike => {
						self.state_in_comment_like(c, cbs);
					}
					State::InSpecialComment => {
						self.state_in_special_comment(c, cbs);
					}
					State::BeforeAttributeName => {
						self.state_before_attribute_name(c, cbs);
					}
					State::InTagName => {
						if !is_end_of_tag_section(c) {
							match self.skip_to(is_end_of_tag_section) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_in_tag_name(c, cbs);
					}
					State::InClosingTagName => {
						if !is_end_of_tag_section(c) {
							match self.skip_to(is_end_of_tag_section) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_in_closing_tag_name(c, cbs);
					}
					State::BeforeTagName => {
						self.state_before_tag_name(c, cbs);
					}
					State::AfterAttributeName => {
						self.state_after_attribute_name(c, cbs);
					}
					State::InAttributeValueSq => {
						if self.decode_entities && c != SINGLE_QUOTE && c != AMP {
							match self.skip_to(|c| c == SINGLE_QUOTE || c == AMP) {
								Some(next) => c = next,
								None => break 'dispatch,
							}
						}
						self.state_in_attribute_value_single_quotes(c, cbs);
					}
					State::BeforeAttributeValue => {
						self.state_before_attribute_value(c, cbs);
					}
					State::BeforeClosingTagName => {
						self.state_before_closing_tag_name(c);
					}
					State::AfterClosingTagName => {
						self.state_after_closing_tag_name(c);
					}
					State::InAttributeValueNq => {
						self.state_in_attribute_value_no_quotes(c, cbs);
					}
					State::InSelfClosingTag => {
						self.state_in_self_closing_tag(c, cbs);
					}
					State::InDeclaration => {
						self.state_in_declaration(c, cbs);
					}
					State::BeforeDeclaration => {
						self.state_before_declaration(c, cbs);
					}
					State::BeforeComment => {
						self.state_before_comment(c, cbs);
					}
					State::InProcessingInstruction => {
						self.state_in_processing_instruction(c, cbs);
					}
					State::InEntity => {
						self.state_in_entity(cbs);
					}
				}
			}
			self.index += 1;
			if cbs.has_events() {
				return false;
			}
		}
		self.cleanup(cbs);
		true
	}

	fn finish<C: Callbacks>(&mut self, cbs: &mut C) {
		if self.state == State::InEntity {
			let mut emitted = Emitted::default();
			self.entity_decoder.end(&mut emitted);
			for &(cp, consumed) in emitted.as_slice() {
				self.emit_code_point(cp, consumed, cbs);
			}
			self.state = self.base_state;
		}

		self.handle_trailing_data(cbs);

		cbs.onend();
	}

	fn handle_trailing_comment_like_data<C: Callbacks>(&mut self, end_index: i32, cbs: &mut C) -> bool {
		if self.state != State::InCommentLike {
			return false;
		}

		if self.current_sequence == Sequence::CdataEnd {
			if self.xml_mode {
				if self.section_start < end_index {
					cbs.oncdata(self.section_start, end_index, 0);
				}
			} else {
				/* In HTML mode, unclosed CDATA is a bogus comment. */
				let cdata_start = self.section_start - Sequence::Cdata.len() - 1;
				cbs.oncomment(cdata_start, end_index, 0);
			}
		} else {
			let offset = if self.xml_mode {
				0
			} else {
				self.sequence_index.min(Sequence::CommentEnd.len() - 1)
			};
			cbs.oncomment(self.section_start, end_index, offset);
		}

		true
	}

	fn handle_trailing_markup_declaration<C: Callbacks>(&mut self, end_index: i32, cbs: &mut C) -> bool {
		if self.xml_mode {
			return match self.state {
				State::InSpecialComment |
				State::BeforeComment |
				State::CDATASequence |
				State::DeclarationSequence |
				State::InDeclaration => {
					cbs.ontext(self.section_start, end_index);
					true
				}
				_ => false,
			};
		}

		match self.state {
			State::BeforeDeclaration |
			State::InSpecialComment |
			State::BeforeComment |
			State::CDATASequence => {
				cbs.oncomment(self.section_start, end_index, 0);
				true
			}
			State::DeclarationSequence => {
				if self.sequence_index != Sequence::Doctype.len() {
					cbs.oncomment(self.section_start, end_index, 0);
				}
				true
			}
			State::InDeclaration => true,
			_ => false,
		}
	}

	/// Handle any trailing data.
	fn handle_trailing_data<C: Callbacks>(&mut self, cbs: &mut C) {
		let end_index = self.buffer_end();

		if self.handle_trailing_comment_like_data(end_index, cbs) ||
			self.handle_trailing_markup_declaration(end_index, cbs)
		{
			return;
		}

		// If there is no remaining data, we are done.
		if self.section_start >= end_index {
			return;
		}

		match self.state {
			State::InTagName |
			State::BeforeAttributeName |
			State::BeforeAttributeValue |
			State::AfterAttributeName |
			State::InAttributeName |
			State::InAttributeValueSq |
			State::InAttributeValueDq |
			State::InAttributeValueNq |
			State::InClosingTagName => {
				/*
				 * If we are currently in an opening or closing tag, us not calling the
				 * respective callback signals that the tag should be ignored.
				 */
			}
			_ => {
				cbs.ontext(self.section_start, end_index);
			}
		}
	}

	fn emit_code_point<C: Callbacks>(&mut self, cp: u32, consumed: i32, cbs: &mut C) {
		if self.base_state != State::Text && self.base_state != State::InSpecialTag {
			if self.section_start < self.entity_start {
				cbs.onattribdata(self.section_start, self.entity_start);
			}
			self.section_start = self.entity_start + consumed;
			self.index = self.section_start - 1;

			cbs.onattribentity(cp);
		} else {
			if self.section_start < self.entity_start {
				cbs.ontext(self.section_start, self.entity_start);
			}
			self.section_start = self.entity_start + consumed;
			self.index = self.section_start - 1;

			cbs.ontextentity(cp, self.section_start);
		}
	}
}
