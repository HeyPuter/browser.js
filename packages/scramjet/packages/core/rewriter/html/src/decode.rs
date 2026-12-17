//! Streaming entity decoder, ported from `src/shared/htmlparser/decode.ts`
//! (entities 8.0.0's `decode.ts`, with `decode-codepoint.ts` and
//! `internal/bin-trie-flags.ts` inlined).
//!
//! The one structural change: upstream hands each decoded code point to a
//! callback from inside `write`. Here `write` and `end` return them in an
//! [`Emitted`] instead, and the tokenizer replays them before it looks at the
//! return value - the same order of effects, without the decoder having to
//! borrow the tokenizer that owns it.

pub use crate::decode_data::{HTML_DECODE_TREE, XML_DECODE_TREE};

/// Bit flags & masks for the binary trie encoding used for entity decoding.
///
/// Bit layout (16 bits total):
/// 15..14 VALUE_LENGTH   (+1 encoding; 0 => no value)
/// 13     FLAG13.        If valueLength>0: semicolon required flag (implicit ';').
///                       If valueLength==0: compact run flag.
/// 12..7  BRANCH_LENGTH  Branch length (0 => single branch in 6..0 if jumpOffset==char) OR run length (when compact run)
/// 6..0   JUMP_TABLE     Jump offset (jump table) OR single-branch char code OR first run char
mod bin_trie_flags {
	pub const VALUE_LENGTH: u16 = 0b1100_0000_0000_0000;
	pub const FLAG13: u16 = 0b0010_0000_0000_0000;
	pub const BRANCH_LENGTH: u16 = 0b0001_1111_1000_0000;
	pub const JUMP_TABLE: u16 = 0b0000_0000_0111_1111;
}
use bin_trie_flags::{BRANCH_LENGTH, FLAG13, JUMP_TABLE, VALUE_LENGTH};

// Adapted from https://github.com/mathiasbynens/he/blob/36afe179392226cf1b6ccdb16ebbb7a5a844d93a/src/he.js#L106-L134
fn decode_map(code_point: u32) -> Option<u32> {
	Some(match code_point {
		0 => 65_533,
		// C1 Unicode control character reference replacements
		128 => 8364,
		130 => 8218,
		131 => 402,
		132 => 8222,
		133 => 8230,
		134 => 8224,
		135 => 8225,
		136 => 710,
		137 => 8240,
		138 => 352,
		139 => 8249,
		140 => 338,
		142 => 381,
		145 => 8216,
		146 => 8217,
		147 => 8220,
		148 => 8221,
		149 => 8226,
		150 => 8211,
		151 => 8212,
		152 => 732,
		153 => 8482,
		154 => 353,
		155 => 8250,
		156 => 339,
		158 => 382,
		159 => 376,
		_ => return None,
	})
}

/// Replace the given code point with a replacement character if it is a
/// surrogate or is outside the valid range. Otherwise return the code
/// point unchanged.
fn replace_code_point(code_point: u32) -> u32 {
	if (0xd8_00..=0xdf_ff).contains(&code_point) || code_point > 0x10_ff_ff {
		return 0xff_fd;
	}

	decode_map(code_point).unwrap_or(code_point)
}

const NUM: u16 = 35; // "#"
const SEMI: u16 = 59; // ";"
const EQUALS: u16 = 61; // "="
const ZERO: u16 = 48; // "0"
const NINE: u16 = 57; // "9"
const LOWER_A: u16 = 97; // "a"
const LOWER_F: u16 = 102; // "f"
const LOWER_X: u16 = 120; // "x"
const LOWER_Z: u16 = 122; // "z"
const UPPER_A: u16 = 65; // "A"
const UPPER_F: u16 = 70; // "F"
const UPPER_Z: u16 = 90; // "Z"

/// Bit that needs to be set to convert an upper case ASCII character to lower case
const TO_LOWER_BIT: u16 = 0b10_0000;

/// Numeric references accumulate without bound upstream (a JS number, which
/// ends at `Infinity`); anything past the Unicode range decodes to U+FFFD all
/// the same, so the value is clamped here rather than allowed to overflow.
const NUMERIC_CEILING: u32 = 0x11_00_00;

fn is_number(code: u16) -> bool {
	(ZERO..=NINE).contains(&code)
}

fn is_hexadecimal_character(code: u16) -> bool {
	(UPPER_A..=UPPER_F).contains(&code) || (LOWER_A..=LOWER_F).contains(&code)
}

fn is_ascii_alpha_numeric(code: u16) -> bool {
	(UPPER_A..=UPPER_Z).contains(&code) || (LOWER_A..=LOWER_Z).contains(&code) || is_number(code)
}

/// Checks if the given character is a valid end character for an entity in an attribute.
///
/// Attribute values that aren't terminated properly aren't parsed, and shouldn't lead to a parser error.
/// See the example in https://html.spec.whatwg.org/multipage/parsing.html#named-character-reference-state
fn is_entity_in_attribute_invalid_end(code: u16) -> bool {
	code == EQUALS || is_ascii_alpha_numeric(code)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntityDecoderState {
	EntityStart,
	NumericStart,
	NumericDecimal,
	NumericHex,
	NamedEntity,
}

/// Decoding mode for named entities.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DecodingMode {
	/// Entities in text nodes that can end with any character.
	Legacy = 0,
	/// Only allow entities terminated with a semicolon.
	Strict = 1,
	/// Entities in attributes have limitations on ending characters.
	Attribute = 2,
}

/// The code points one `write` or `end` decoded, in order, each with the
/// number of characters the entity consumed. A named entity decodes to at most
/// two code points.
#[derive(Default)]
pub struct Emitted {
	len: usize,
	code_points: [(u32, i32); 2],
}

impl Emitted {
	fn push(&mut self, code_point: u32, consumed: i32) {
		self.code_points[self.len] = (code_point, consumed);
		self.len += 1;
	}

	pub fn as_slice(&self) -> &[(u32, i32)] {
		&self.code_points[..self.len]
	}
}

/// Token decoder with support of writing partial entities.
pub struct EntityDecoder {
	/// The tree used to decode entities.
	decode_tree: &'static [u16],

	/// The current state of the decoder.
	state: EntityDecoderState,
	/// Characters that were consumed while parsing an entity.
	consumed: i32,
	/// The result of the entity.
	///
	/// Either the result index of a numeric entity, or the codepoint of a
	/// numeric entity.
	result: u32,

	/// The current index in the decode tree.
	tree_index: i32,
	/// The number of characters that were consumed in excess.
	excess: i32,
	/// The mode in which the decoder is operating.
	decode_mode: DecodingMode,
	/// The number of characters that have been consumed in the current run.
	run_consumed: i32,
}

impl EntityDecoder {
	pub fn new(decode_tree: &'static [u16]) -> Self {
		Self {
			decode_tree,
			state: EntityDecoderState::EntityStart,
			consumed: 1,
			result: 0,
			tree_index: 0,
			excess: 1,
			decode_mode: DecodingMode::Strict,
			run_consumed: 0,
		}
	}

	/// `decodeTree[index]`. Out of range is `undefined` upstream, which every
	/// use masks to 0.
	#[inline]
	fn tree(&self, index: i32) -> u16 {
		usize::try_from(index)
			.ok()
			.and_then(|index| self.decode_tree.get(index))
			.copied()
			.unwrap_or(0)
	}

	/// Resets the instance to make it reusable.
	pub fn start_entity(&mut self, decode_mode: DecodingMode) {
		self.decode_mode = decode_mode;
		self.state = EntityDecoderState::EntityStart;
		self.result = 0;
		self.tree_index = 0;
		self.excess = 1;
		self.consumed = 1;
		self.run_consumed = 0;
	}

	/// Write an entity to the decoder. This can be called multiple times with partial entities.
	/// If the entity is incomplete, the decoder will return -1.
	///
	/// Mirrors the implementation of `getDecoder`, but with the ability to stop decoding if the
	/// entity is incomplete, and resume when the next string is written.
	///
	/// Returns the number of characters that were consumed, or -1 if the entity is incomplete.
	pub fn write(&mut self, input: &[u16], offset: usize, out: &mut Emitted) -> i32 {
		match self.state {
			EntityDecoderState::EntityStart => {
				if input.get(offset) == Some(&NUM) {
					self.state = EntityDecoderState::NumericStart;
					self.consumed += 1;
					return self.state_numeric_start(input, offset + 1, out);
				}
				self.state = EntityDecoderState::NamedEntity;
				self.state_named_entity(input, offset, out)
			}

			EntityDecoderState::NumericStart => self.state_numeric_start(input, offset, out),

			EntityDecoderState::NumericDecimal => self.state_numeric_decimal(input, offset, out),

			EntityDecoderState::NumericHex => self.state_numeric_hex(input, offset, out),

			EntityDecoderState::NamedEntity => self.state_named_entity(input, offset, out),
		}
	}

	/// Switches between the numeric decimal and hexadecimal states.
	///
	/// Equivalent to the `Numeric character reference state` in the HTML spec.
	fn state_numeric_start(&mut self, input: &[u16], offset: usize, out: &mut Emitted) -> i32 {
		if offset >= input.len() {
			return -1;
		}

		if (input[offset] | TO_LOWER_BIT) == LOWER_X {
			self.state = EntityDecoderState::NumericHex;
			self.consumed += 1;
			return self.state_numeric_hex(input, offset + 1, out);
		}

		self.state = EntityDecoderState::NumericDecimal;
		self.state_numeric_decimal(input, offset, out)
	}

	/// Parses a hexadecimal numeric entity.
	///
	/// Equivalent to the `Hexademical character reference state` in the HTML spec.
	fn state_numeric_hex(&mut self, input: &[u16], mut offset: usize, out: &mut Emitted) -> i32 {
		while offset < input.len() {
			let char = input[offset];
			if is_number(char) || is_hexadecimal_character(char) {
				// Convert hex digit to value (0-15); 'a'/'A' -> 10.
				let digit = if char <= NINE {
					char - ZERO
				} else {
					(char | TO_LOWER_BIT) - LOWER_A + 10
				};
				self.result = (self.result * 16 + u32::from(digit)).min(NUMERIC_CEILING);
				self.consumed += 1;
				offset += 1;
			} else {
				return self.emit_numeric_entity(char, 3, out);
			}
		}
		-1 // Incomplete entity
	}

	/// Parses a decimal numeric entity.
	///
	/// Equivalent to the `Decimal character reference state` in the HTML spec.
	fn state_numeric_decimal(
		&mut self,
		input: &[u16],
		mut offset: usize,
		out: &mut Emitted,
	) -> i32 {
		while offset < input.len() {
			let char = input[offset];
			if is_number(char) {
				self.result = (self.result * 10 + u32::from(char - ZERO)).min(NUMERIC_CEILING);
				self.consumed += 1;
				offset += 1;
			} else {
				return self.emit_numeric_entity(char, 2, out);
			}
		}
		-1 // Incomplete entity
	}

	/// Validate and emit a numeric entity.
	///
	/// Implements the logic from the `Hexademical character reference start
	/// state` and `Numeric character reference end state` in the HTML spec.
	///
	/// `last_cp` is the last code point of the entity, used to see if the
	/// entity was terminated with a semicolon. `expected_length` is the minimum
	/// number of characters that should be consumed, used to validate that at
	/// least one digit was consumed.
	fn emit_numeric_entity(&mut self, last_cp: u16, expected_length: i32, out: &mut Emitted) -> i32 {
		// Ensure we consumed at least one digit.
		if self.consumed <= expected_length {
			return 0;
		}

		// Figure out if this is a legit end of the entity
		if last_cp == SEMI {
			self.consumed += 1;
		} else if self.decode_mode == DecodingMode::Strict {
			return 0;
		}

		out.push(replace_code_point(self.result), self.consumed);

		self.consumed
	}

	/// Parses a named entity.
	///
	/// Equivalent to the `Named character reference state` in the HTML spec.
	fn state_named_entity(&mut self, input: &[u16], mut offset: usize, out: &mut Emitted) -> i32 {
		let mut current = self.tree(self.tree_index);
		// The length is the number of bytes of the value, including the current byte.
		let mut value_length = i32::from((current & VALUE_LENGTH) >> 14);

		while offset < input.len() {
			// Handle compact runs (possibly inline): valueLength == 0 and SEMI_REQUIRED bit set.
			if value_length == 0 && (current & FLAG13) != 0 {
				let run_length = i32::from((current & BRANCH_LENGTH) >> 7); /* 2..63 */

				// If we are starting a run, check the first char.
				if self.run_consumed == 0 {
					let first_char = current & JUMP_TABLE;
					if input[offset] != first_char {
						return if self.result == 0 {
							0
						} else {
							self.emit_not_terminated_named_entity(out)
						};
					}
					offset += 1;
					self.excess += 1;
					self.run_consumed += 1;
				}

				// Check remaining characters in the run.
				while self.run_consumed < run_length {
					if offset >= input.len() {
						return -1;
					}

					let char_index_in_packed = self.run_consumed - 1;
					let packed_word = self.tree(self.tree_index + 1 + (char_index_in_packed >> 1));
					let expected_char = if char_index_in_packed % 2 == 0 {
						packed_word & 0xff
					} else {
						(packed_word >> 8) & 0xff
					};

					if input[offset] != expected_char {
						self.run_consumed = 0;
						return if self.result == 0 {
							0
						} else {
							self.emit_not_terminated_named_entity(out)
						};
					}
					offset += 1;
					self.excess += 1;
					self.run_consumed += 1;
				}

				self.run_consumed = 0;
				self.tree_index += 1 + (run_length >> 1);
				current = self.tree(self.tree_index);
				value_length = i32::from((current & VALUE_LENGTH) >> 14);
			}

			if offset >= input.len() {
				break;
			}

			let char = input[offset];

			/*
			 * Implicit semicolon handling for nodes that require a semicolon but
			 * don't have an explicit ';' branch stored in the trie. If we have
			 * a value on the current node, it requires a semicolon, and the
			 * current input character is a semicolon, emit the entity using the
			 * current node (without descending further).
			 */
			if char == SEMI && value_length != 0 && (current & FLAG13) != 0 {
				return self.emit_named_entity_data(
					self.tree_index,
					value_length,
					self.consumed + self.excess,
					out,
				);
			}

			self.tree_index = determine_branch(
				self.decode_tree,
				current,
				self.tree_index + value_length.max(1),
				char,
			);

			if self.tree_index < 0 {
				return if self.result == 0 ||
					// If we are parsing an attribute
					(self.decode_mode == DecodingMode::Attribute &&
						// We shouldn't have consumed any characters after the entity,
						(value_length == 0 ||
							// And there should be no invalid characters.
							is_entity_in_attribute_invalid_end(char)))
				{
					0
				} else {
					self.emit_not_terminated_named_entity(out)
				};
			}

			current = self.tree(self.tree_index);
			value_length = i32::from((current & VALUE_LENGTH) >> 14);

			// If the branch is a value, store it and continue
			if value_length != 0 {
				// If the entity is terminated by a semicolon, we are done.
				if char == SEMI {
					return self.emit_named_entity_data(
						self.tree_index,
						value_length,
						self.consumed + self.excess,
						out,
					);
				}

				// If we encounter a non-terminated (legacy) entity while parsing strictly, then ignore it.
				if self.decode_mode != DecodingMode::Strict && (current & FLAG13) == 0 {
					self.result = self.tree_index as u32;
					self.consumed += self.excess;
					self.excess = 0;
				}
			}
			// Increment offset & excess for next iteration
			offset += 1;
			self.excess += 1;
		}

		-1
	}

	/// Emit a named entity that was not terminated with a semicolon.
	/// Returns the number of characters consumed.
	fn emit_not_terminated_named_entity(&mut self, out: &mut Emitted) -> i32 {
		let result = self.result as i32;

		let value_length = i32::from((self.tree(result) & VALUE_LENGTH) >> 14);

		self.emit_named_entity_data(result, value_length, self.consumed, out);

		self.consumed
	}

	/// Emit a named entity.
	///
	/// `result` is the index of the entity in the decode tree, `value_length`
	/// the number of bytes in the entity and `consumed` the number of
	/// characters consumed, which is also what it returns.
	fn emit_named_entity_data(
		&self,
		result: i32,
		value_length: i32,
		consumed: i32,
		out: &mut Emitted,
	) -> i32 {
		out.push(
			u32::from(if value_length == 1 {
				self.tree(result) & !(VALUE_LENGTH | FLAG13)
			} else {
				self.tree(result + 1)
			}),
			consumed,
		);
		if value_length == 3 {
			// For multi-byte values, we need to emit the second byte.
			out.push(u32::from(self.tree(result + 2)), consumed);
		}

		consumed
	}

	/// Signal to the parser that the end of the input was reached.
	///
	/// Remaining data will be emitted. Returns the number of characters
	/// consumed.
	pub fn end(&mut self, out: &mut Emitted) -> i32 {
		match self.state {
			EntityDecoderState::NamedEntity => {
				// Emit a named entity if we have one.
				if self.result != 0 &&
					(self.decode_mode != DecodingMode::Attribute ||
						self.result == self.tree_index as u32)
				{
					self.emit_not_terminated_named_entity(out)
				} else {
					0
				}
			}
			// Otherwise, emit a numeric entity if we have one.
			EntityDecoderState::NumericDecimal => self.emit_numeric_entity(0, 2, out),
			EntityDecoderState::NumericHex => self.emit_numeric_entity(0, 3, out),
			EntityDecoderState::NumericStart => 0,
			EntityDecoderState::EntityStart => {
				// Return 0 if we have no entity.
				0
			}
		}
	}
}

/// Determines the branch of the current node that is taken given the current
/// character. This function is used to traverse the trie.
///
/// `node_index` is the index immediately after the current node header.
/// Returns the index of the next node, or -1 if no branch is taken.
fn determine_branch(decode_tree: &[u16], current: u16, node_index: i32, char: u16) -> i32 {
	let tree = |index: i32| -> i32 {
		usize::try_from(index)
			.ok()
			.and_then(|index| decode_tree.get(index))
			.map_or(0, |value| i32::from(*value))
	};
	let branch_count = i32::from((current & BRANCH_LENGTH) >> 7);
	let jump_offset = i32::from(current & JUMP_TABLE);
	let char = i32::from(char);

	// Case 1: Single branch encoded in jump offset
	if branch_count == 0 {
		return if jump_offset != 0 && char == jump_offset {
			node_index
		} else {
			-1
		};
	}

	// Case 2: Multiple branches encoded in jump table
	if jump_offset != 0 {
		let value = char - jump_offset;

		return if value < 0 || value >= branch_count {
			-1
		} else {
			tree(node_index + value) - 1
		};
	}

	// Case 3: Multiple branches encoded in packed dictionary (two keys per uint16)
	let packed_key_slots = (branch_count + 1) >> 1;

	/*
	 * Treat packed keys as a virtual sorted array of length `branchCount`.
	 * Key(i) = low byte for even i, high byte for odd i in slot i>>1.
	 */
	let mut lo = 0;
	let mut hi = branch_count - 1;

	while lo <= hi {
		let mid = (lo + hi) >> 1;
		let slot = mid >> 1;
		let packed = tree(node_index + slot);
		let mid_key = (packed >> ((mid & 1) * 8)) & 0xff;

		match mid_key.cmp(&char) {
			std::cmp::Ordering::Less => lo = mid + 1,
			std::cmp::Ordering::Greater => hi = mid - 1,
			std::cmp::Ordering::Equal => return tree(node_index + packed_key_slots + mid),
		}
	}

	-1
}
