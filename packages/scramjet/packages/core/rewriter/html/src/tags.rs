//! Tag names, interned.
//!
//! Upstream keeps names as strings and answers every structural question - is
//! it void, does it close the open `<p>`, is it an integration point - with a
//! string-keyed `Set` or `Map` lookup per tag. Here every name the parser asks
//! about is a [`Tag`], found once when the name is read; the tables become
//! `match`es over it, and a [`Name`] holding a known tag carries no string at
//! all. Names are compared exactly as upstream compares them, case and all:
//! `foreignObject` is a known tag and `foreignobject` is not.

/// Every tag name one of upstream's tables mentions. Anything else is `Other`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tag {
	Other,
	A,
	Address,
	AnnotationXml,
	Area,
	Article,
	Aside,
	Base,
	Basefont,
	Blockquote,
	Body,
	Br,
	Button,
	Col,
	Command,
	Datalist,
	Dd,
	Desc,
	Details,
	Div,
	Dl,
	Dt,
	Embed,
	Fieldset,
	Figcaption,
	Figure,
	Footer,
	ForeignObject,
	Form,
	Frame,
	H1,
	H2,
	H3,
	H4,
	H5,
	H6,
	Head,
	Header,
	Hr,
	Image,
	Img,
	Input,
	Isindex,
	Keygen,
	Li,
	Link,
	Main,
	Math,
	Meta,
	Mi,
	Mn,
	Mo,
	Ms,
	Mtext,
	Nav,
	Ol,
	Optgroup,
	Option,
	Output,
	P,
	Param,
	Pre,
	Rp,
	Rt,
	Script,
	Section,
	Select,
	Source,
	Svg,
	Table,
	Tbody,
	Td,
	Textarea,
	Tfoot,
	Th,
	Thead,
	Title,
	Tr,
	Track,
	Ul,
	Wbr,
}

/// The longest name [`Tag`] or [`SVG_ADJUSTED`] knows, in code units.
const MAX_KNOWN: usize = 19;

/// `units` as ASCII bytes, if it is ASCII and no longer than any known name.
fn ascii(units: &[u16], buf: &mut [u8; MAX_KNOWN]) -> Option<usize> {
	if units.len() > MAX_KNOWN {
		return None;
	}
	for (index, &unit) in units.iter().enumerate() {
		if unit >= 0x80 {
			return None;
		}
		buf[index] = unit as u8;
	}
	Some(units.len())
}

impl Tag {
	pub fn of(units: &[u16]) -> Tag {
		let mut buf = [0; MAX_KNOWN];
		let Some(len) = ascii(units, &mut buf) else {
			return Tag::Other;
		};
		match &buf[..len] {
			b"a" => Tag::A,
			b"address" => Tag::Address,
			b"annotation-xml" => Tag::AnnotationXml,
			b"area" => Tag::Area,
			b"article" => Tag::Article,
			b"aside" => Tag::Aside,
			b"base" => Tag::Base,
			b"basefont" => Tag::Basefont,
			b"blockquote" => Tag::Blockquote,
			b"body" => Tag::Body,
			b"br" => Tag::Br,
			b"button" => Tag::Button,
			b"col" => Tag::Col,
			b"command" => Tag::Command,
			b"datalist" => Tag::Datalist,
			b"dd" => Tag::Dd,
			b"desc" => Tag::Desc,
			b"details" => Tag::Details,
			b"div" => Tag::Div,
			b"dl" => Tag::Dl,
			b"dt" => Tag::Dt,
			b"embed" => Tag::Embed,
			b"fieldset" => Tag::Fieldset,
			b"figcaption" => Tag::Figcaption,
			b"figure" => Tag::Figure,
			b"footer" => Tag::Footer,
			b"foreignObject" => Tag::ForeignObject,
			b"form" => Tag::Form,
			b"frame" => Tag::Frame,
			b"h1" => Tag::H1,
			b"h2" => Tag::H2,
			b"h3" => Tag::H3,
			b"h4" => Tag::H4,
			b"h5" => Tag::H5,
			b"h6" => Tag::H6,
			b"head" => Tag::Head,
			b"header" => Tag::Header,
			b"hr" => Tag::Hr,
			b"image" => Tag::Image,
			b"img" => Tag::Img,
			b"input" => Tag::Input,
			b"isindex" => Tag::Isindex,
			b"keygen" => Tag::Keygen,
			b"li" => Tag::Li,
			b"link" => Tag::Link,
			b"main" => Tag::Main,
			b"math" => Tag::Math,
			b"meta" => Tag::Meta,
			b"mi" => Tag::Mi,
			b"mn" => Tag::Mn,
			b"mo" => Tag::Mo,
			b"ms" => Tag::Ms,
			b"mtext" => Tag::Mtext,
			b"nav" => Tag::Nav,
			b"ol" => Tag::Ol,
			b"optgroup" => Tag::Optgroup,
			b"option" => Tag::Option,
			b"output" => Tag::Output,
			b"p" => Tag::P,
			b"param" => Tag::Param,
			b"pre" => Tag::Pre,
			b"rp" => Tag::Rp,
			b"rt" => Tag::Rt,
			b"script" => Tag::Script,
			b"section" => Tag::Section,
			b"select" => Tag::Select,
			b"source" => Tag::Source,
			b"svg" => Tag::Svg,
			b"table" => Tag::Table,
			b"tbody" => Tag::Tbody,
			b"td" => Tag::Td,
			b"textarea" => Tag::Textarea,
			b"tfoot" => Tag::Tfoot,
			b"th" => Tag::Th,
			b"thead" => Tag::Thead,
			b"title" => Tag::Title,
			b"tr" => Tag::Tr,
			b"track" => Tag::Track,
			b"ul" => Tag::Ul,
			b"wbr" => Tag::Wbr,
			_ => Tag::Other,
		}
	}
}

/// A tag name. Known names are just their [`Tag`]; any other keeps its code
/// units. Two names are equal exactly when their strings are.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Name {
	pub tag: Tag,
	text: Box<[u16]>,
}

impl Name {
	pub fn new(units: &[u16]) -> Name {
		let tag = Tag::of(units);
		Name {
			tag,
			text: if tag == Tag::Other {
				units.into()
			} else {
				Box::default()
			},
		}
	}

	pub fn known(tag: Tag) -> Name {
		Name {
			tag,
			text: Box::default(),
		}
	}
}

/// `openImpliesClose.get(new)?.has(open)`: whether opening `new` closes an
/// `open` element on top of the stack.
pub fn open_implies_close(new: Tag, open: Tag) -> bool {
	use Tag::*;
	let form_tags = |t| matches!(t, Input | Option | Optgroup | Select | Button | Datalist | Textarea);
	let p_tag = |t| t == P;
	let heading_tags = |t| matches!(t, H1 | H2 | H3 | H4 | H5 | H6 | P);
	let table_section_tags = |t| matches!(t, Thead | Tbody);
	let ddt_tags = |t| matches!(t, Dd | Dt);
	let rtp_tags = |t| matches!(t, Rt | Rp);

	match new {
		Tr => matches!(open, Tr | Th | Td),
		Th => open == Th,
		Td => matches!(open, Thead | Th | Td),
		Body => matches!(open, Head | Link | Script),
		A => open == A,
		Li => open == Li,
		P => p_tag(open),
		H1 | H2 | H3 | H4 | H5 | H6 => heading_tags(open),
		Select | Input | Output | Button | Datalist | Textarea => form_tags(open),
		Option => open == Option,
		Optgroup => matches!(open, Optgroup | Option),
		Dd | Dt => ddt_tags(open),
		Address | Article | Aside | Blockquote | Details | Div | Dl | Fieldset | Figcaption |
		Figure | Footer | Form | Header | Hr | Main | Nav | Ol | Pre | Section | Table | Ul => {
			p_tag(open)
		}
		Rt | Rp => rtp_tags(open),
		Tbody | Tfoot => table_section_tags(open),
		_ => false,
	}
}

/// `voidElements.has(name)`.
pub fn is_void(tag: Tag) -> bool {
	use Tag::*;
	matches!(
		tag,
		Area | Base |
			Basefont | Br | Col | Command |
			Embed | Frame | Hr | Img |
			Input | Isindex | Keygen | Link |
			Meta | Param | Source | Track |
			Wbr
	)
}

/// `foreignContextElements.has(name)`.
pub fn is_foreign_context_element(tag: Tag) -> bool {
	matches!(tag, Tag::Math | Tag::Svg)
}

/// `htmlIntegrationElements.has(name)`.
///
/// Entries must use the SVG-adjusted casing (e.g. "foreignObject" not
/// "foreignobject") since they are compared against adjusted tag names.
pub fn is_html_integration_element(tag: Tag) -> bool {
	use Tag::*;
	matches!(
		tag,
		Mi | Mo | Mn | Ms | Mtext | AnnotationXml | ForeignObject | Desc | Title
	)
}

/// Names the JS side has as constants, by index. The first 37 are the values
/// of upstream's `svgTagNameAdjustments`, in its order; `Parser.ts` keeps the
/// same table.
pub const ATOMS: [&str; 40] = [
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
];
pub const ATOM_IMG: u8 = 37;
pub const ATOM_P: u8 = 38;
pub const ATOM_BR: u8 = 39;

/// `svgTagNameAdjustments.get(name)`, as an index into [`ATOMS`].
pub fn svg_adjustment(units: &[u16]) -> Option<u8> {
	let mut buf = [0; MAX_KNOWN];
	let len = ascii(units, &mut buf)?;
	// the keys are the lowercased values, so compare against those
	let mut index = 0;
	while index < ATOM_IMG {
		let adjusted = ATOMS[index as usize].as_bytes();
		if adjusted.len() == len &&
			adjusted
				.iter()
				.zip(&buf[..len])
				.all(|(a, b)| a.to_ascii_lowercase() == *b)
		{
			return Some(index);
		}
		index += 1;
	}
	None
}

/// The [`Name`] of an atom.
pub fn atom_name(atom: u8) -> Name {
	let mut units = [0u16; MAX_KNOWN];
	let bytes = ATOMS[atom as usize].as_bytes();
	for (unit, byte) in units.iter_mut().zip(bytes) {
		*unit = u16::from(*byte);
	}
	Name::new(&units[..bytes.len()])
}
