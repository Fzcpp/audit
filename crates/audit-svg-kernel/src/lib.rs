//! audit-svg-kernel — standalone SVG kernel for core ABI v2 Phase 6 (M202).
//!
//! Implements the `air_svg_*` namespace designed in the M199 survey §5
//! (`CAP_SVG 0x200`, namespace ABI version 1, 9 exports) as a pure-Rust,
//! dependency-free crate:
//!
//! - [`svg1`]: strict fail-closed codec for the SVG1 snapshot blob (20-word
//!   header, 16-word node rows, attr/style/custom rows, deduplicated UTF-8
//!   string pool).
//! - [`css`] / [`paint`] / [`serialize`]: byte-parity port of
//!   `src/air-svg/serialize.mjs` `serializeSvgNode` — tag/attr allowlists,
//!   CSS tokenizer/escape/URL sanitizer, `currentColor` baking, paint-alpha
//!   splitting, inline→attribute folding, `<style>` rewriting, nested
//!   viewport transform baking, attribute/text escaping.
//! - [`wasm_abi`]: the 9 `air_svg_*` C ABI exports (feature `wasm-abi`,
//!   on by default; standalone `dist/audit_svg_kernel.wasm`).
//! - [`core_embed`]: embedding surface for rlib linkage into `audit-core`
//!   (feature `core-embed`).
//!
//! The crate is not linked into `crates/audit-core` yet; the runtime keeps
//! raster/registry host-side. See `README.md`.

#![deny(unsafe_code)]

pub mod css;
#[cfg(feature = "core-embed")]
pub mod core_embed;
pub mod paint;
pub mod query;
pub mod serialize;
pub mod svg1;
pub mod text;
#[cfg(feature = "wasm-abi")]
#[allow(unsafe_code)]
pub mod wasm_abi;

pub use query::{
    build_custom_scope, parse_css_length_px, parse_svg_length_attr, parse_view_box,
    record_length_px, resolve_var_token_value_query, resolve_var_tokens_query,
    resolved_style_signature, run_query, svg_aspect_ratio_of, svg_css_width_px_of,
    svg_intrinsic_size_of, CssWidth, Size, ViewBox, WidthChannel,
};
pub use serialize::{serialize_doc, validate_options};
pub use svg1::{decode_svg1, decode_svg1_bytes, encode_svg1, Svg1Attr, Svg1Custom, Svg1Doc, Svg1Error, Svg1Node, Svg1Style};

use std::cell::RefCell;

/// Namespace ABI version returned by `air_svg_abi_version()` (M199 §5: 1).
pub const ABI_VERSION: u32 = 1;

/// Core ABI v2 capability bit for the SVG namespace (M199 §1.1: `CAP_SVG 0x200`).
pub const CAP_SVG: u32 = 0x200;

/// SVG1 blob magic word (little-endian bytes `53 56 47 31` = "SVG1").
pub const SVG1_MAGIC: u32 = 0x3147_5653;
pub const SVG1_MAGIC_BYTES: [u8; 4] = *b"SVG1";
pub const SVG1_VERSION: u32 = 1;
pub const SVG1_HEADER_WORDS: usize = 20;
pub const SVG1_NODE_STRIDE: usize = 16;
pub const SVG1_ATTR_STRIDE: usize = 3;
pub const SVG1_STYLE_STRIDE: usize = 3;
pub const SVG1_CUSTOM_STRIDE: usize = 2;
/// Upper bound for the packed string pool bytes (M199 §5: 64 MiB).
pub const SVG1_STRING_POOL_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Upper bound for the per-namespace staging buffer / input blob bytes.
pub const SVG1_MAX_INPUT_BYTES: usize = 64 * 1024 * 1024;
/// Maximum subtree depth accepted by the serializer (`MAX_DEPTH`).
pub const MAX_DEPTH: usize = 512;

pub const STATUS_OK: u32 = 0;
pub const STATUS_BAD_HANDLE: u32 = 1;
pub const STATUS_INVALID_ARGUMENT: u32 = 2;
pub const STATUS_BAD_POINTER: u32 = 3;
pub const STATUS_INPUT_NOT_SET: u32 = 4;

/// Option-level serializer errors (`SERIALIZE_ERROR_BASE + index`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SerializeError {
    InvalidWidthOption,
    InvalidHeightOption,
    InvalidColorOption(&'static str),
    InvalidOverrideColorOption(&'static str),
}

impl SerializeError {
    pub fn code(&self) -> u32 {
        match self {
            SerializeError::InvalidWidthOption => 200,
            SerializeError::InvalidHeightOption => 201,
            SerializeError::InvalidColorOption(_) => 202,
            SerializeError::InvalidOverrideColorOption(_) => 203,
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            SerializeError::InvalidWidthOption => "INVALID_WIDTH_OPTION",
            SerializeError::InvalidHeightOption => "INVALID_HEIGHT_OPTION",
            SerializeError::InvalidColorOption(_) => "INVALID_COLOR_OPTION",
            SerializeError::InvalidOverrideColorOption(_) => "INVALID_OVERRIDE_COLOR_OPTION",
        }
    }
}

impl std::fmt::Display for SerializeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {:?}", self.name(), self)
    }
}

/// Unified error type (decode + option validation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SvgError {
    Decode(Svg1Error),
    Serialize(SerializeError),
}

impl SvgError {
    pub fn code(&self) -> u32 {
        match self {
            SvgError::Decode(e) => e.code(),
            SvgError::Serialize(e) => e.code(),
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            SvgError::Decode(e) => e.name(),
            SvgError::Serialize(e) => e.name(),
        }
    }
}

impl From<Svg1Error> for SvgError {
    fn from(e: Svg1Error) -> Self {
        SvgError::Decode(e)
    }
}

impl From<SerializeError> for SvgError {
    fn from(e: SerializeError) -> Self {
        SvgError::Serialize(e)
    }
}

impl std::fmt::Display for SvgError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SvgError::Decode(e) => write!(f, "{}", e),
            SvgError::Serialize(e) => write!(f, "{}", e),
        }
    }
}

/// Safe Rust session mirroring the `air_svg_*` handle contract: stores the
/// last accepted SVG1 snapshot and the UTF-8 markup output of the last
/// successful serialize call.
#[derive(Debug, Default)]
pub struct SvgSession {
    doc: Option<Svg1Doc>,
    output: Vec<u8>,
    last_status: u32,
}

impl SvgSession {
    pub fn new() -> Self {
        SvgSession::default()
    }

    /// Decode + validate an SVG1 word stream atomically. On failure the
    /// previous snapshot is kept and `last_status` records the typed code.
    pub fn set_input_words(&mut self, words: &[u32]) -> u32 {
        match decode_svg1(words) {
            Ok(doc) => match serialize::validate_options(&doc) {
                Ok(_) => {
                    self.doc = Some(doc);
                    self.output.clear();
                    self.last_status = STATUS_OK;
                    STATUS_OK
                }
                Err(err) => {
                    self.last_status = err.code();
                    self.last_status
                }
            },
            Err(err) => {
                self.last_status = err.code();
                self.last_status
            }
        }
    }

    /// Decode + validate an SVG1 byte stream (length must be a multiple of 4).
    pub fn set_input_bytes(&mut self, bytes: &[u8]) -> u32 {
        if bytes.len() % 4 != 0 {
            self.last_status = Svg1Error::TruncatedHeader(bytes.len() / 4).code();
            return self.last_status;
        }
        let mut words = Vec::with_capacity(bytes.len() / 4);
        for chunk in bytes.chunks_exact(4) {
            words.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        self.set_input_words(&words)
    }

    /// Run the serializer over the stored snapshot. Returns `STATUS_OK` and
    /// stores the UTF-8 markup in the output buffer, or a typed error code
    /// (the output buffer is cleared on error).
    pub fn serialize(&mut self) -> u32 {
        let doc = match &self.doc {
            Some(doc) => doc,
            None => {
                self.output.clear();
                self.last_status = STATUS_INPUT_NOT_SET;
                return STATUS_INPUT_NOT_SET;
            }
        };
        match serialize::serialize_doc(doc) {
            Ok(markup) => {
                self.output = markup.into_bytes();
                self.last_status = STATUS_OK;
                STATUS_OK
            }
            Err(err) => {
                self.output.clear();
                self.last_status = err.code();
                self.last_status
            }
        }
    }

    pub fn output(&self) -> &[u8] {
        &self.output
    }

    pub fn last_status(&self) -> u32 {
        self.last_status
    }

    #[allow(dead_code)] // used by the wasm-abi feature
    pub(crate) fn set_last_status(&mut self, status: u32) {
        self.last_status = status;
    }

    pub fn has_input(&self) -> bool {
        self.doc.is_some()
    }
}

thread_local! {
    static SESSIONS: RefCell<Vec<Option<SvgSession>>> = const { RefCell::new(Vec::new()) };
}

/// Run `f` over the session behind `handle`. The session is temporarily taken
/// out of the slot table so no `RefCell` borrow is held while `f` runs: a
/// trap inside `f` (panic = abort on wasm) can then not leave the table
/// borrowed and poison every later call; the slot is restored on normal
/// return.
#[allow(dead_code)] // used by the wasm-abi / core-embed features
pub(crate) fn with_session<R>(handle: u32, f: impl FnOnce(&mut SvgSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    let index = (handle - 1) as usize;
    let mut session = SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        list.get_mut(index).and_then(|slot| slot.take())
    })?;
    let result = f(&mut session);
    SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        if let Some(slot) = list.get_mut(index) {
            if slot.is_none() {
                *slot = Some(session);
            }
        }
    });
    Some(result)
}

#[allow(dead_code)] // used by the wasm-abi / core-embed features
pub(crate) fn create_session() -> u32 {
    SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        for (i, slot) in list.iter_mut().enumerate() {
            if slot.is_none() {
                *slot = Some(SvgSession::new());
                return (i + 1) as u32;
            }
        }
        if list.try_reserve(1).is_err() {
            return 0;
        }
        list.push(Some(SvgSession::new()));
        list.len() as u32
    })
}

#[allow(dead_code)] // used by the wasm-abi / core-embed features
pub(crate) fn free_session(handle: u32) -> bool {
    if handle == 0 {
        return false;
    }
    SESSIONS.with(|cell| {
        let mut list = cell.borrow_mut();
        match list.get_mut((handle - 1) as usize) {
            Some(slot) if slot.is_some() => {
                *slot = None;
                true
            }
            _ => false,
        }
    })
}
