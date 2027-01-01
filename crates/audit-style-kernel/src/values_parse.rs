//! M489 `values-parse` feature (default off): bounded C ABI over the internal
//! Rust CSS value parsers in [`crate::values`] (`parse_length`, `parse_color`,
//! `parse_filter_list`, `parse_transform`).
//!
//! The wasm exports (`air_style_value_*`, 11 functions) follow the
//! `selector-parse` conventions: the input text is UTF-8 borrowed from the
//! shared `audit-arena` Style slot window (status `11` out-of-bounds / `12`
//! misaligned; `len == 0` is accepted at any pointer and reports
//! [`VALUE_ERR_EMPTY`]), every parse writes fixed-stride little-endian
//! records into a persistent thread-local `Vec<u32>` buffer (f32 bit patterns
//! and u32 codes; see [`LENGTH_STRIDE`], [`COLOR_STRIDE`], [`FILTER_STRIDE`],
//! [`TRANSFORM_STRIDE`]) plus an auxiliary UTF-8 text buffer for `calc()`
//! expressions and filter `url()` strings, and every parse resets the
//! previous result fail-closed. No caller pointer is ever wrapped in a `Vec`
//! or freed; the result buffers are wasm-owned and their pointers stay valid
//! until the next `air_style_value_parse_*` call.
//!
//! Status codes: `0` ok; `1` empty input; `2` parser rejected the input
//! (`VALUE_ERR_INVALID`); `3` invalid UTF-8 (`VALUE_ERR_BAD_INPUT`); `4`
//! bounded limit exceeded or a numeric field not representable as finite f32
//! (`VALUE_ERR_LIMIT`); `11` out-of-bounds span; `12` misaligned pointer.

use crate::contract::{
    FILTER_KIND_BLUR, FILTER_KIND_BRIGHTNESS, FILTER_KIND_CONTRAST, FILTER_KIND_DROP_SHADOW,
    FILTER_KIND_GRAYSCALE, FILTER_KIND_HUE_ROTATE, FILTER_KIND_INVERT, FILTER_KIND_OPACITY,
    FILTER_KIND_SATURATE, FILTER_KIND_SEPIA, FILTER_KIND_URL,
};
use crate::values::{
    parse_color, parse_filter_list_ch, parse_length, parse_transform, trim_ws, Color, FilterStep,
    LenUnit, LengthCtx, TransformOutcome,
};

/// `air_style_value_abi_version()`.
pub const VALUE_ABI_VERSION: u32 = 1;

// Typed status codes (`11`/`12` reuse the crate-wide input statuses).
pub const VALUE_OK: u32 = 0;
pub const VALUE_ERR_EMPTY: u32 = 1;
pub const VALUE_ERR_INVALID: u32 = 2;
pub const VALUE_ERR_BAD_INPUT: u32 = 3;
pub const VALUE_ERR_LIMIT: u32 = 4;

/// Byte strides of the fixed-size records written into the thread-local
/// `Vec<u32>` result buffer (all little-endian u32 words).
pub const LENGTH_STRIDE: u32 = 16;
pub const COLOR_STRIDE: u32 = 16;
pub const FILTER_STRIDE: u32 = 44;
pub const TRANSFORM_STRIDE: u32 = 48;

/// `calc()` expression / filter `url()` byte offsets are `NO_TEXT` when the
/// record carries no text slice into `air_style_value_text_ptr/len`.
pub const NO_TEXT: u32 = u32::MAX;

/// Maximum filter steps per `parse_filter_list` call (fail closed with
/// [`VALUE_ERR_LIMIT`]).
pub const MAX_FILTER_STEPS: usize = 1024;
/// Maximum auxiliary text bytes (calc expressions + filter urls) per call.
pub const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;

// `parse_length` unit codes (record word 0).
pub const LEN_UNIT_PX: u32 = 0;
pub const LEN_UNIT_EM: u32 = 1;
pub const LEN_UNIT_REM: u32 = 2;
pub const LEN_UNIT_CH: u32 = 3;
pub const LEN_UNIT_PERCENT: u32 = 4;
pub const LEN_UNIT_VW: u32 = 5;
pub const LEN_UNIT_VH: u32 = 6;
pub const LEN_UNIT_AUTO: u32 = 7;
pub const LEN_UNIT_NONE: u32 = 8;
pub const LEN_UNIT_CALC: u32 = 9;

/// Encode a finite `f64` as canonical f32 bits (`-0.0` normalized to `+0.0`);
/// `None` fail-closed when the value is not representable as finite f32.
fn f32_bits(value: f64) -> Option<u32> {
    let v = value as f32;
    if !v.is_finite() {
        return None;
    }
    Some(if v == 0.0 { 0.0f32.to_bits() } else { v.to_bits() })
}

fn length_unit_code(unit: &LenUnit) -> u32 {
    match unit {
        LenUnit::Px => LEN_UNIT_PX,
        LenUnit::Em => LEN_UNIT_EM,
        LenUnit::Rem => LEN_UNIT_REM,
        LenUnit::Ch => LEN_UNIT_CH,
        LenUnit::Percent => LEN_UNIT_PERCENT,
        LenUnit::Vw => LEN_UNIT_VW,
        LenUnit::Vh => LEN_UNIT_VH,
        LenUnit::Auto => LEN_UNIT_AUTO,
        LenUnit::None => LEN_UNIT_NONE,
        LenUnit::Calc => LEN_UNIT_CALC,
    }
}

fn filter_kind_code(kind: &str) -> Option<u32> {
    match kind {
        "blur" => Some(FILTER_KIND_BLUR),
        "brightness" => Some(FILTER_KIND_BRIGHTNESS),
        "contrast" => Some(FILTER_KIND_CONTRAST),
        "grayscale" => Some(FILTER_KIND_GRAYSCALE),
        "invert" => Some(FILTER_KIND_INVERT),
        "opacity" => Some(FILTER_KIND_OPACITY),
        "saturate" => Some(FILTER_KIND_SATURATE),
        "sepia" => Some(FILTER_KIND_SEPIA),
        "hue-rotate" => Some(FILTER_KIND_HUE_ROTATE),
        "url" => Some(FILTER_KIND_URL),
        "drop-shadow" => Some(FILTER_KIND_DROP_SHADOW),
        _ => None,
    }
}

/// Parse `text` with [`crate::values::parse_length`] and store the single
/// 16-byte record: `[unit code, value f32 bits, expression offset,
/// expression byte length]`. `calc()` expressions are copied into the
/// thread-local text buffer; all other units report `NO_TEXT` / `0`.
pub fn parse_length_record(text: &str) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    let len = match parse_length(text) {
        Some(len) => len,
        None => {
            abi_state::set_err(VALUE_ERR_INVALID);
            return VALUE_ERR_INVALID;
        }
    };
    let unit_code = length_unit_code(&len.unit);
    let numeric = if matches!(len.unit, LenUnit::Calc | LenUnit::Auto | LenUnit::None) {
        0.0
    } else {
        len.value
    };
    let value_bits = match f32_bits(numeric) {
        Some(bits) => bits,
        None => {
            abi_state::set_err(VALUE_ERR_LIMIT);
            return VALUE_ERR_LIMIT;
        }
    };
    let mut record = vec![unit_code, value_bits, NO_TEXT, 0];
    let mut text_buf = Vec::new();
    if len.unit == LenUnit::Calc {
        let bytes = len.expression.as_bytes();
        if bytes.len() > MAX_TEXT_BYTES {
            abi_state::set_err(VALUE_ERR_LIMIT);
            return VALUE_ERR_LIMIT;
        }
        record[2] = 0;
        record[3] = bytes.len() as u32;
        text_buf.extend_from_slice(bytes);
    }
    abi_state::set_ok(record, 1, LENGTH_STRIDE, text_buf);
    VALUE_OK
}

/// Parse `text` with [`crate::values::parse_color`] and store the single
/// 16-byte record: `[r, g, b, a]` as f32 bit patterns.
///
/// `current` resolves `currentcolor` (and `color-mix()` operands); `None`
/// makes `currentcolor` fail closed with [`VALUE_ERR_INVALID`].
pub fn parse_color_record(text: &str, current: Option<Color>) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    if let Some(cur) = current {
        if !(cur.r.is_finite() && cur.g.is_finite() && cur.b.is_finite() && cur.a.is_finite()) {
            abi_state::set_err(VALUE_ERR_INVALID);
            return VALUE_ERR_INVALID;
        }
    }
    let color = match parse_color(text, current) {
        Some(color) => color,
        None => {
            abi_state::set_err(VALUE_ERR_INVALID);
            return VALUE_ERR_INVALID;
        }
    };
    let channels = [color.r, color.g, color.b, color.a];
    let mut record = Vec::with_capacity(4);
    for channel in channels {
        match f32_bits(channel) {
            Some(bits) => record.push(bits),
            None => {
                abi_state::set_err(VALUE_ERR_LIMIT);
                return VALUE_ERR_LIMIT;
            }
        }
    }
    abi_state::set_ok(record, 1, COLOR_STRIDE, Vec::new());
    VALUE_OK
}

/// Parse `text` with [`crate::values::parse_filter_list`] and store one
/// 44-byte record per step: `[kind, value f32, offset_x f32, offset_y f32,
/// blur f32, color r f32, color g f32, color b f32, color a f32, url offset,
/// url byte length]`. `kind` uses the `contract::FILTER_KIND_*` codes; fields
/// not applicable to the step kind are `0` (`0.0`); `url()` strings are
/// copied into the thread-local text buffer.
pub fn parse_filter_list_record(text: &str, current: Color, ctx: &LengthCtx) -> u32 {
    parse_filter_list_record_ch(text, current, ctx, None)
}

pub fn parse_filter_list_record_ch(
    text: &str,
    current: Color,
    ctx: &LengthCtx,
    ch: Option<f64>,
) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    if !(current.r.is_finite()
        && current.g.is_finite()
        && current.b.is_finite()
        && current.a.is_finite())
    {
        abi_state::set_err(VALUE_ERR_INVALID);
        return VALUE_ERR_INVALID;
    }
    let steps = match parse_filter_list_ch(text, current, ctx, ch) {
        Some(steps) => steps,
        None => {
            abi_state::set_err(VALUE_ERR_INVALID);
            return VALUE_ERR_INVALID;
        }
    };
    if steps.len() > MAX_FILTER_STEPS {
        abi_state::set_err(VALUE_ERR_LIMIT);
        return VALUE_ERR_LIMIT;
    }
    let mut records: Vec<u32> = Vec::with_capacity(steps.len() * 11);
    let mut text_buf: Vec<u8> = Vec::new();
    for step in &steps {
        let mut value = 0.0f64;
        let mut offset_x = 0.0f64;
        let mut offset_y = 0.0f64;
        let mut blur = 0.0f64;
        let mut color = [0.0f64; 4];
        let mut url_offset = NO_TEXT;
        let mut url_len = 0u32;
        let kind = match step {
            FilterStep::Url { url } => {
                let bytes = url.as_bytes();
                if bytes.len() > MAX_TEXT_BYTES || text_buf.len() + bytes.len() > MAX_TEXT_BYTES {
                    abi_state::set_err(VALUE_ERR_LIMIT);
                    return VALUE_ERR_LIMIT;
                }
                url_offset = text_buf.len() as u32;
                url_len = bytes.len() as u32;
                text_buf.extend_from_slice(bytes);
                FILTER_KIND_URL
            }
            FilterStep::DropShadow {
                offset_x: ox,
                offset_y: oy,
                blur: b,
                color: c,
            } => {
                offset_x = *ox;
                offset_y = *oy;
                blur = *b;
                color = [c.r, c.g, c.b, c.a];
                FILTER_KIND_DROP_SHADOW
            }
            FilterStep::Blur { value: v } => {
                value = *v;
                FILTER_KIND_BLUR
            }
            FilterStep::HueRotate { value: v } => {
                value = *v;
                FILTER_KIND_HUE_ROTATE
            }
            FilterStep::Adjust { kind, value: v } => {
                value = *v;
                match filter_kind_code(kind) {
                    Some(code) => code,
                    None => {
                        abi_state::set_err(VALUE_ERR_LIMIT);
                        return VALUE_ERR_LIMIT;
                    }
                }
            }
        };
        let numeric = [value, offset_x, offset_y, blur, color[0], color[1], color[2], color[3]];
        records.push(kind);
        for n in numeric {
            match f32_bits(n) {
                Some(bits) => records.push(bits),
                None => {
                    abi_state::set_err(VALUE_ERR_LIMIT);
                    return VALUE_ERR_LIMIT;
                }
            }
        }
        records.push(url_offset);
        records.push(url_len);
    }
    let count = steps.len() as u32;
    abi_state::set_ok(records, count, FILTER_STRIDE, text_buf);
    VALUE_OK
}

/// Parse `text` with [`crate::values::parse_transform`] and store the single
/// 48-byte record: `[matrix[0..6] f32, pct_w[0..2] f32, pct_h[0..2] f32,
/// has_percent u32, reserved 0]`. `pct_w`/`pct_h` are percent-unit
/// translation coefficient vectors (`tx += (pctW[0]*W + pctH[0]*H) / 100`,
/// `ty += (pctW[1]*W + pctH[1]*H) / 100`), matching the JS
/// `parseTransform` record. `none` and malformed input fail closed with
/// [`VALUE_ERR_INVALID`].
pub fn parse_transform_record(text: &str, ctx: &LengthCtx) -> u32 {
    if trim_ws(text).is_empty() {
        abi_state::set_err(VALUE_ERR_EMPTY);
        return VALUE_ERR_EMPTY;
    }
    let result = match parse_transform(text, ctx) {
        TransformOutcome::Ok(result) => result,
        TransformOutcome::Invalid => {
            abi_state::set_err(VALUE_ERR_INVALID);
            return VALUE_ERR_INVALID;
        }
    };
    let mut record = Vec::with_capacity(12);
    let numbers = [
        result.matrix[0],
        result.matrix[1],
        result.matrix[2],
        result.matrix[3],
        result.matrix[4],
        result.matrix[5],
        result.pct_w[0],
        result.pct_w[1],
        result.pct_h[0],
        result.pct_h[1],
    ];
    for n in numbers {
        match f32_bits(n) {
            Some(bits) => record.push(bits),
            None => {
                abi_state::set_err(VALUE_ERR_LIMIT);
                return VALUE_ERR_LIMIT;
            }
        }
    }
    record.push(if result.has_percent { 1 } else { 0 });
    record.push(0);
    abi_state::set_ok(record, 1, TRANSFORM_STRIDE, Vec::new());
    VALUE_OK
}

/// Thread-local last-result state for the `values-parse` ABI (no mutable
/// static globals; single-threaded on `wasm32-unknown-unknown`).
pub mod abi_state {
    use std::cell::RefCell;

    pub struct ValueState {
        /// 4-byte-aligned record words from the last successful parse.
        pub records: Vec<u32>,
        pub record_count: u32,
        pub record_stride: u32,
        /// Auxiliary UTF-8 text (calc expressions / filter urls).
        pub text: Vec<u8>,
        /// Status code of the last parse (`0` = ok).
        pub error_code: u32,
    }

    impl Default for ValueState {
        fn default() -> Self {
            ValueState {
                records: Vec::new(),
                record_count: 0,
                record_stride: 0,
                text: Vec::new(),
                error_code: 0,
            }
        }
    }

    thread_local! {
        static VALUE_STATE: RefCell<ValueState> = RefCell::new(ValueState::default());
    }

    /// Materialize the thread-local values state (embedder `init` hook).
    pub fn touch_state() {
        VALUE_STATE.with(|cell| {
            let _ = cell.borrow();
        });
    }

    /// Record a successful parse: replaces the record and text buffers and
    /// clears the error code.
    pub fn set_ok(records: Vec<u32>, record_count: u32, record_stride: u32, text: Vec<u8>) {
        VALUE_STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            st.records = records;
            st.record_count = record_count;
            st.record_stride = record_stride;
            st.text = text;
            st.error_code = super::VALUE_OK;
        });
    }

    /// Record a failed parse: clears every result buffer fail-closed (no
    /// stale record can be read after an error) and stores the status code.
    pub fn set_err(code: u32) {
        VALUE_STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            st.records.clear();
            st.record_count = 0;
            st.record_stride = 0;
            st.text.clear();
            st.error_code = code;
        });
    }

    pub fn result_ptr() -> u32 {
        VALUE_STATE.with(|cell| {
            let st = cell.borrow();
            if st.records.is_empty() {
                0
            } else {
                st.records.as_ptr() as usize as u32
            }
        })
    }

    pub fn result_count() -> u32 {
        VALUE_STATE.with(|cell| cell.borrow().record_count)
    }

    pub fn result_stride() -> u32 {
        VALUE_STATE.with(|cell| cell.borrow().record_stride)
    }

    pub fn text_ptr() -> u32 {
        VALUE_STATE.with(|cell| {
            let st = cell.borrow();
            if st.text.is_empty() {
                0
            } else {
                st.text.as_ptr() as usize as u32
            }
        })
    }

    pub fn text_len() -> u32 {
        VALUE_STATE.with(|cell| cell.borrow().text.len() as u32)
    }

    pub fn error_code() -> u32 {
        VALUE_STATE.with(|cell| cell.borrow().error_code)
    }

    /// Native pointer analogue of [`result_ptr`] for 64-bit Rust callers.
    pub fn result_pointer() -> usize {
        VALUE_STATE.with(|cell| {
            let st = cell.borrow();
            if st.records.is_empty() {
                0
            } else {
                st.records.as_ptr() as usize
            }
        })
    }

    /// Test/embedding accessor (owned copy of the record words).
    pub fn records() -> Vec<u32> {
        VALUE_STATE.with(|cell| cell.borrow().records.clone())
    }

    /// Test/embedding accessor (owned copy of the text buffer).
    pub fn text() -> Vec<u8> {
        VALUE_STATE.with(|cell| cell.borrow().text.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh_thread(f: impl FnOnce() + Send + 'static) {
        std::thread::spawn(f).join().expect("values_parse test thread panicked");
    }

    fn f32_from_bits(bits: u32) -> f32 {
        f32::from_bits(bits)
    }

    #[test]
    fn length_records_cover_units_and_calc_text() {
        fresh_thread(|| {
            assert_eq!(parse_length_record("12.5px"), VALUE_OK);
            let rec = abi_state::records();
            assert_eq!(rec.len(), 4);
            assert_eq!(rec[0], LEN_UNIT_PX);
            assert_eq!(f32_from_bits(rec[1]), 12.5);
            assert_eq!(rec[2], NO_TEXT);
            assert_eq!(rec[3], 0);
            assert_eq!(abi_state::result_count(), 1);
            assert_eq!(abi_state::result_stride(), LENGTH_STRIDE);
            assert_eq!(abi_state::error_code(), 0);

            assert_eq!(parse_length_record("2em"), VALUE_OK);
            assert_eq!(abi_state::records()[0], LEN_UNIT_EM);
            assert_eq!(f32_from_bits(abi_state::records()[1]), 2.0);

            assert_eq!(parse_length_record("auto"), VALUE_OK);
            assert_eq!(abi_state::records()[0], LEN_UNIT_AUTO);
            assert_eq!(f32_from_bits(abi_state::records()[1]), 0.0);

            assert_eq!(parse_length_record("calc(100% - 10px)"), VALUE_OK);
            let rec = abi_state::records();
            assert_eq!(rec[0], LEN_UNIT_CALC);
            assert_eq!(rec[2], 0);
            assert_eq!(rec[3] as usize, "calc(100% - 10px)".len());
            assert_eq!(abi_state::text(), b"calc(100% - 10px)".to_vec());
            assert_ne!(abi_state::text_ptr(), 0);
        });
    }

    #[test]
    fn length_errors_fail_closed_and_clear_stale_results() {
        fresh_thread(|| {
            assert_eq!(parse_length_record("10px"), VALUE_OK);
            assert_ne!(abi_state::result_ptr(), 0);
            assert_eq!(parse_length_record("bogus"), VALUE_ERR_INVALID);
            assert_eq!(abi_state::error_code(), VALUE_ERR_INVALID);
            assert_eq!(abi_state::result_ptr(), 0);
            assert_eq!(abi_state::result_count(), 0);
            assert_eq!(abi_state::result_stride(), 0);
            assert_eq!(abi_state::text_ptr(), 0);
            assert_eq!(parse_length_record("  "), VALUE_ERR_EMPTY);
            assert_eq!(abi_state::error_code(), VALUE_ERR_EMPTY);
            // 1e300px parses in f64 but overflows f32 -> typed limit error.
            assert_eq!(parse_length_record("1e300px"), VALUE_ERR_LIMIT);
            assert_eq!(abi_state::error_code(), VALUE_ERR_LIMIT);
        });
    }

    #[test]
    fn color_records_resolve_currentcolor_and_mixes() {
        fresh_thread(|| {
            assert_eq!(parse_color_record("#ff0000", None), VALUE_OK);
            let rec = abi_state::records();
            assert_eq!(rec.len(), 4);
            assert_eq!(f32_from_bits(rec[0]), 1.0);
            assert_eq!(f32_from_bits(rec[1]), 0.0);
            assert_eq!(f32_from_bits(rec[2]), 0.0);
            assert_eq!(f32_from_bits(rec[3]), 1.0);
            assert_eq!(abi_state::result_stride(), COLOR_STRIDE);

            assert_eq!(parse_color_record("currentcolor", None), VALUE_ERR_INVALID);
            assert_eq!(abi_state::error_code(), VALUE_ERR_INVALID);
            let cur = Color { r: 0.25, g: 0.5, b: 0.75, a: 1.0 };
            assert_eq!(parse_color_record("currentcolor", Some(cur)), VALUE_OK);
            let rec = abi_state::records();
            assert_eq!(f32_from_bits(rec[0]), 0.25);
            assert_eq!(f32_from_bits(rec[1]), 0.5);
            assert_eq!(f32_from_bits(rec[2]), 0.75);
            assert_eq!(f32_from_bits(rec[3]), 1.0);

            assert_eq!(parse_color_record("not-a-color", None), VALUE_ERR_INVALID);
            let nan = Color { r: f64::NAN, g: 0.0, b: 0.0, a: 1.0 };
            assert_eq!(parse_color_record("red", Some(nan)), VALUE_ERR_INVALID);
        });
    }

    #[test]
    fn filter_records_cover_steps_urls_and_limits() {
        fresh_thread(|| {
            let ctx = LengthCtx::new(16.0, 16.0, 1000.0, 800.0);
            assert_eq!(
                parse_filter_list_record("blur(4px) brightness(120%)", Color::BLACK, &ctx),
                VALUE_OK
            );
            let rec = abi_state::records();
            assert_eq!(rec.len(), 22);
            assert_eq!(abi_state::result_count(), 2);
            assert_eq!(abi_state::result_stride(), FILTER_STRIDE);
            assert_eq!(rec[0], FILTER_KIND_BLUR);
            assert_eq!(f32_from_bits(rec[1]), 4.0);
            assert_eq!(rec[11], FILTER_KIND_BRIGHTNESS);
            assert_eq!(f32_from_bits(rec[12]), 1.2);

            assert_eq!(
                parse_filter_list_record("drop-shadow(2px 3px 4px rgba(0,0,0,0.5))", Color::BLACK, &ctx),
                VALUE_OK
            );
            let rec = abi_state::records();
            assert_eq!(rec[0], FILTER_KIND_DROP_SHADOW);
            assert_eq!(f32_from_bits(rec[2]), 2.0);
            assert_eq!(f32_from_bits(rec[3]), 3.0);
            assert_eq!(f32_from_bits(rec[4]), 4.0);
            assert_eq!(f32_from_bits(rec[5]), 0.0);
            assert_eq!(f32_from_bits(rec[8]), 0.5);
            assert_eq!(rec[9], NO_TEXT);

            assert_eq!(parse_filter_list_record("url(icon.svg)", Color::BLACK, &ctx), VALUE_OK);
            let rec = abi_state::records();
            assert_eq!(rec[0], FILTER_KIND_URL);
            assert_eq!(rec[9], 0);
            assert_eq!(rec[10] as usize, "icon.svg".len());
            assert_eq!(abi_state::text(), b"icon.svg".to_vec());

            assert_eq!(parse_filter_list_record("none", Color::BLACK, &ctx), VALUE_OK);
            assert_eq!(abi_state::result_count(), 0);
            assert_eq!(abi_state::result_ptr(), 0);
            assert_eq!(abi_state::result_stride(), FILTER_STRIDE);

            assert_eq!(parse_filter_list_record("bogus", Color::BLACK, &ctx), VALUE_ERR_INVALID);
            assert_eq!(abi_state::result_count(), 0);
            assert_eq!(abi_state::result_stride(), 0);
        });
    }

    #[test]
    fn transform_records_cover_matrix_and_percent_coefficients() {
        fresh_thread(|| {
            let ctx = LengthCtx::new(16.0, 16.0, 1000.0, 800.0);
            assert_eq!(
                parse_transform_record("translate(10px, 20px) scale(2)", &ctx),
                VALUE_OK
            );
            let rec = abi_state::records();
            assert_eq!(rec.len(), 12);
            assert_eq!(abi_state::result_stride(), TRANSFORM_STRIDE);
            let m: Vec<f32> = rec[0..6].iter().map(|b| f32_from_bits(*b)).collect();
            assert_eq!(m, vec![2.0, 0.0, 0.0, 2.0, 10.0, 20.0]);
            assert_eq!(rec[10], 0);

            assert_eq!(parse_transform_record("translate(50%, 10%)", &ctx), VALUE_OK);
            let rec = abi_state::records();
            assert_eq!(f32_from_bits(rec[6]), 50.0);
            assert_eq!(f32_from_bits(rec[7]), 0.0);
            assert_eq!(f32_from_bits(rec[8]), 0.0);
            assert_eq!(f32_from_bits(rec[9]), 10.0);
            assert_eq!(rec[10], 1);

            assert_eq!(parse_transform_record("none", &ctx), VALUE_ERR_INVALID);
            assert_eq!(parse_transform_record("rotate(90deg)", &ctx), VALUE_OK);
            assert_eq!(parse_transform_record("translate(10px", &ctx), VALUE_ERR_INVALID);
            assert_eq!(abi_state::result_stride(), 0);
        });
    }

    #[test]
    fn state_is_thread_local() {
        fresh_thread(|| {
            assert_eq!(parse_length_record("5px"), VALUE_OK);
            assert_ne!(abi_state::result_ptr(), 0);
            let (count, stride, err) = std::thread::spawn(|| {
                (abi_state::result_count(), abi_state::result_stride(), abi_state::error_code())
            })
            .join()
            .unwrap();
            assert_eq!((count, stride, err), (0, 0, 0));
        });
    }
}
