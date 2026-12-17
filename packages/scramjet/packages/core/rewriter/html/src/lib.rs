//! htmlparser2's tokenizer and parser, and the entity decoder they use,
//! ported from scramjet's vendored copy in `src/shared/htmlparser`. See that
//! directory's README for how the two halves fit together.

pub mod decode;
mod decode_data;
mod lower;
pub mod parser;
pub mod recorder;
pub mod tags;
pub mod tokenizer;
