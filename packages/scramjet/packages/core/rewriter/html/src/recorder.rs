//! The tokenizer on its own, recording its callbacks as events - what
//! upstream's `Tokenizer.spec.ts` observes. Only the wasm build's debug
//! feature exposes it.

use crate::tokenizer::{Callbacks, QuoteType};

/// The callbacks, numbered in the order `Tokenizer.ts` declares them. Each
/// event is the number followed by the callback's arguments.
pub mod callback {
	pub const ONATTRIBDATA: i32 = 0; // start, endIndex
	pub const ONATTRIBENTITY: i32 = 1; // codepoint
	pub const ONATTRIBEND: i32 = 2; // quote, endIndex
	pub const ONATTRIBNAME: i32 = 3; // start, endIndex
	pub const ONCDATA: i32 = 4; // start, endIndex, endOffset
	pub const ONCLOSETAG: i32 = 5; // start, endIndex
	pub const ONCOMMENT: i32 = 6; // start, endIndex, endOffset
	pub const ONDECLARATION: i32 = 7; // start, endIndex
	pub const ONEND: i32 = 8;
	pub const ONOPENTAGEND: i32 = 9; // endIndex
	pub const ONOPENTAGNAME: i32 = 10; // start, endIndex
	pub const ONPROCESSINGINSTRUCTION: i32 = 11; // start, endIndex
	pub const ONSELFCLOSINGTAG: i32 = 12; // endIndex
	pub const ONTEXT: i32 = 13; // start, endIndex
	pub const ONTEXTENTITY: i32 = 14; // codepoint, endIndex
}
use callback::*;

/// Records every callback. It is never in foreign content, and scripting is
/// enabled, as for the spec's callbacks object.
#[derive(Default)]
pub struct Recorder {
	pub events: Vec<i32>,
}

impl Recorder {
	fn record(&mut self, callback: i32, arguments: &[i32]) {
		self.events.push(callback);
		self.events.extend_from_slice(arguments);
	}
}

impl Callbacks for Recorder {
	fn onattribdata(&mut self, start: i32, end_index: i32) {
		self.record(ONATTRIBDATA, &[start, end_index]);
	}
	fn onattribentity(&mut self, codepoint: u32) {
		self.record(ONATTRIBENTITY, &[codepoint as i32]);
	}
	fn onattribend(&mut self, quote: QuoteType, end_index: i32) {
		self.record(ONATTRIBEND, &[quote as i32, end_index]);
	}
	fn onattribname(&mut self, start: i32, end_index: i32) {
		self.record(ONATTRIBNAME, &[start, end_index]);
	}
	fn oncdata(&mut self, start: i32, end_index: i32, end_offset: i32) {
		self.record(ONCDATA, &[start, end_index, end_offset]);
	}
	fn onclosetag(&mut self, start: i32, end_index: i32) {
		self.record(ONCLOSETAG, &[start, end_index]);
	}
	fn oncomment(&mut self, start: i32, end_index: i32, end_offset: i32) {
		self.record(ONCOMMENT, &[start, end_index, end_offset]);
	}
	fn ondeclaration(&mut self, start: i32, end_index: i32) {
		self.record(ONDECLARATION, &[start, end_index]);
	}
	fn onend(&mut self) {
		self.record(ONEND, &[]);
	}
	fn onopentagend(&mut self, end_index: i32) {
		self.record(ONOPENTAGEND, &[end_index]);
	}
	fn onopentagname(&mut self, start: i32, end_index: i32) {
		self.record(ONOPENTAGNAME, &[start, end_index]);
	}
	fn onprocessinginstruction(&mut self, start: i32, end_index: i32) {
		self.record(ONPROCESSINGINSTRUCTION, &[start, end_index]);
	}
	fn onselfclosingtag(&mut self, end_index: i32) {
		self.record(ONSELFCLOSINGTAG, &[end_index]);
	}
	fn ontext(&mut self, start: i32, end_index: i32) {
		self.record(ONTEXT, &[start, end_index]);
	}
	fn ontextentity(&mut self, codepoint: u32, end_index: i32) {
		self.record(ONTEXTENTITY, &[codepoint as i32, end_index]);
	}
	fn is_in_foreign_context(&self) -> bool {
		false
	}
	fn is_scripting_enabled(&self) -> bool {
		true
	}
	fn has_events(&self) -> bool {
		!self.events.is_empty()
	}
}
