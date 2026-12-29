//! Re-export of the `audit-arena` leaf crate (M170).
//!
//! `CoreArena`, its constants and the thread-local singleton API live in the
//! zero-dependency `audit-arena` crate so the four kernel crates and the
//! unified core share one canonical arena. This module preserves the existing
//! `audit_core::arena::*` public surface via glob re-export.

pub use audit_arena::*;
