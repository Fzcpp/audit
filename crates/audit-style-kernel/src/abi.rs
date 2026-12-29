//! Prototype `air_style_*` wasm ABI (0 imports, linear memory only).
//!
//! Exports:
//!   air_style_abi_version() -> u32 (1)
//!   air_style_session_new() -> u32 (1-based handle) / 0 on failure
//!   air_style_session_free(handle)
//!   air_style_input_ensure(len: u32) -> u32 (pointer to shared input scratch)
//!   air_style_register_rules(handle, ptr, len) -> u32 (0 ok, 1..9 APR1 error,
//!       10 bad handle, 11 out-of-bounds)
//!   air_style_set_tree(handle, ptr, len) -> u32 (0 ok, 100..106 AST1 error,
//!       10 bad handle, 11 out-of-bounds)
//!   air_style_resolve(handle) -> u32 (0 ok, 10 bad handle, 20 rules not set,
//!       21 tree not set)
//!   air_style_node_count(handle) -> u32
//!   air_style_styles_ptr(handle) -> u32 (node_count * 128 u32 words)
//!   air_style_errors_ptr(handle) -> u32 (node_count u32 row error codes)
//!   air_style_recomputed_count(handle) -> u32 (elements successfully emitted)
//!   air_style_side_bytes_ptr(handle) -> u32 (SST1 binary side-table dump)
//!   air_style_side_bytes_len(handle) -> u32
//!   air_style_side_row_count(handle, kind: u32) -> u32 (kind 0..11)
//!
//! Pointer lifetime: all returned pointers are valid until the next mutating
//! call (`register_rules`, `set_tree`, `resolve`, `session_free`), matching
//! the `air_layout_*` discipline. JS must rebuild typed views after any call
//! that may grow memory.

use crate::side_tables::SIDE_TABLE_COUNT;
use crate::{KernelSession, STATUS_BAD_HANDLE, STATUS_OK, TREE_ERROR_BASE};

static mut SESSIONS: Vec<Option<KernelSession>> = Vec::new();
static mut INPUT: Vec<u8> = Vec::new();

fn sessions() -> &'static mut Vec<Option<KernelSession>> {
    unsafe { &mut *std::ptr::addr_of_mut!(SESSIONS) }
}

fn input() -> &'static mut Vec<u8> {
    unsafe { &mut *std::ptr::addr_of_mut!(INPUT) }
}

fn with_session<R>(handle: u32, f: impl FnOnce(&mut KernelSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    let list = sessions();
    let idx = (handle - 1) as usize;
    list.get_mut(idx).and_then(|slot| slot.as_mut().map(f))
}

fn with_session_ref<R>(handle: u32, f: impl FnOnce(&KernelSession) -> R) -> Option<R> {
    if handle == 0 {
        return None;
    }
    let list = sessions();
    let idx = (handle - 1) as usize;
    list.get(idx).and_then(|slot| slot.as_ref().map(f))
}

#[no_mangle]
pub extern "C" fn air_style_abi_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn air_style_session_new() -> u32 {
    let list = sessions();
    list.push(Some(KernelSession::default()));
    list.len() as u32
}

#[no_mangle]
pub extern "C" fn air_style_session_free(handle: u32) {
    if handle == 0 {
        return;
    }
    let list = sessions();
    let idx = (handle - 1) as usize;
    if let Some(slot) = list.get_mut(idx) {
        *slot = None;
    }
}

#[no_mangle]
pub extern "C" fn air_style_input_ensure(len: u32) -> u32 {
    let buf = input();
    let target = len as usize;
    if buf.len() < target {
        buf.resize(target, 0);
    }
    buf.as_mut_ptr() as u32
}

#[no_mangle]
pub extern "C" fn air_style_input_ptr() -> u32 {
    input().as_mut_ptr() as u32
}

#[no_mangle]
pub extern "C" fn air_style_register_rules(handle: u32, ptr: u32, len: u32) -> u32 {
    let bytes: &[u8] = unsafe {
        if len == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(ptr as usize as *const u8, len as usize)
        }
    };
    match with_session(handle, |session| match session.register_rules(bytes) {
        Ok(()) => STATUS_OK,
        Err(err) => err.code(),
    }) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_style_set_tree(handle: u32, ptr: u32, len: u32) -> u32 {
    let bytes: &[u8] = unsafe {
        if len == 0 {
            &[]
        } else {
            std::slice::from_raw_parts(ptr as usize as *const u8, len as usize)
        }
    };
    match with_session(handle, |session| match session.set_tree(bytes) {
        Ok(()) => STATUS_OK,
        Err(code) => TREE_ERROR_BASE + code,
    }) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_style_resolve(handle: u32) -> u32 {
    match with_session(handle, |session| session.resolve()) {
        Some(status) => status,
        None => STATUS_BAD_HANDLE,
    }
}

#[no_mangle]
pub extern "C" fn air_style_node_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| session.records().len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_styles_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        let rows = session.records();
        if rows.is_empty() {
            0
        } else {
            rows.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_errors_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        let errors = session.errors();
        if errors.is_empty() {
            0
        } else {
            errors.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_recomputed_count(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        session
            .output
            .as_ref()
            .map(|o| o.resolved_nodes)
            .unwrap_or(0)
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_bytes_ptr(handle: u32) -> u32 {
    with_session_ref(handle, |session| {
        if session.side_bytes.is_empty() {
            0
        } else {
            session.side_bytes.as_ptr() as u32
        }
    })
    .unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_bytes_len(handle: u32) -> u32 {
    with_session_ref(handle, |session| session.side_bytes.len() as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn air_style_side_row_count(handle: u32, kind: u32) -> u32 {
    with_session_ref(handle, |session| match session.side_tables() {
        Some(tables) if (kind as usize) < SIDE_TABLE_COUNT => tables.row_counts()[kind as usize] as u32,
        _ => 0,
    })
    .unwrap_or(0)
}
