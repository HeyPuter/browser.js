//! `String.prototype.toLowerCase`, over UTF-16.
//!
//! The parser lowercases tag names to compare them (`</DIV>` closes `<div>`),
//! and the comparison has to agree with the JS that builds the name strings,
//! which still calls `toLowerCase` itself. That is the full Unicode default
//! case mapping, final sigma included - which is also what Rust's
//! `str::to_lowercase` implements. Lone surrogates, which a JS string may hold
//! and a Rust one may not, map to themselves; they are neither cased nor
//! case-ignorable, so they break a final-sigma context in JS too, and each
//! well-formed run around them is lowercased on its own.

/// Whether lowercasing `units` could change it: it has an ASCII capital, or
/// anything outside ASCII.
pub fn may_change(units: &[u16]) -> bool {
	units
		.iter()
		.any(|&unit| unit >= 0x80 || (0x41..=0x5a).contains(&unit))
}

/// Append `units`, lowercased the way JS does, to `out`.
pub fn to_lower_js(units: &[u16], out: &mut Vec<u16>) {
	if units.iter().all(|&unit| unit < 0x80) {
		out.extend(units.iter().map(|&unit| {
			if (0x41..=0x5a).contains(&unit) {
				unit | 0x20
			} else {
				unit
			}
		}));
		return;
	}

	let mut start = 0;
	let mut index = 0;
	while index < units.len() {
		let unit = units[index];
		let pair = (0xd800..0xdc00).contains(&unit) &&
			units
				.get(index + 1)
				.is_some_and(|next| (0xdc00..0xe000).contains(next));
		if pair {
			index += 2;
		} else if (0xd800..0xe000).contains(&unit) {
			// a lone surrogate: lowercase the run before it, keep it as-is
			lower_run(&units[start..index], out);
			out.push(unit);
			index += 1;
			start = index;
		} else {
			index += 1;
		}
	}
	lower_run(&units[start..], out);
}

fn lower_run(units: &[u16], out: &mut Vec<u16>) {
	if units.is_empty() {
		return;
	}
	let run = String::from_utf16(units).expect("a run without lone surrogates");
	out.extend(run.to_lowercase().encode_utf16());
}

#[cfg(test)]
mod tests {
	use super::*;

	fn lower(s: &[u16]) -> Vec<u16> {
		let mut out = Vec::new();
		to_lower_js(s, &mut out);
		out
	}

	fn units(s: &str) -> Vec<u16> {
		s.encode_utf16().collect()
	}

	#[test]
	fn ascii() {
		assert_eq!(lower(&units("DiV-X1")), units("div-x1"));
	}

	#[test]
	fn unicode() {
		// the Kelvin sign lowercases to an ASCII k
		assert_eq!(lower(&units("\u{212A}BD")), units("kbd"));
		assert_eq!(lower(&units("\u{130}")), units("i\u{307}"));
		// final sigma
		assert_eq!(lower(&units("A\u{3A3}")), units("a\u{3C2}"));
		assert_eq!(lower(&units("A\u{3A3}B")), units("a\u{3C3}b"));
	}

	#[test]
	fn lone_surrogates() {
		assert_eq!(
			lower(&[0x41, 0xd800, 0x42, 0xdc00]),
			vec![0x61, 0xd800, 0x62, 0xdc00]
		);
		assert_eq!(
			lower(&[0xd83d, 0xde00, 0xc9]),
			vec![0xd83d, 0xde00, 0xe9]
		);
	}
}
