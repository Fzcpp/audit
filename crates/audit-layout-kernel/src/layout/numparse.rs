// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
// M440 (M410 plan Variant A): CSS decimal fast path for kernel float parse sites, replacing std's FromStr/dec2flt monomorphization
// on the hot path. `scan_number` accepts exactly the Rust decimal grammar
// (optional sign, digits with optional '.', optional exponent with at least one
// digit; no whitespace, no trailing unit) and accumulates up to 19 significant
// digits. Values inside the Clinger exact domain (mantissa < 2^53 / 2^24 and
// |exp10| <= 22 / 10, where the power of ten is exactly representable) are
// scaled with a single IEEE multiply/divide, which is bit-identical to std's
// correctly rounded parse. Everything outside that domain — overflow, underflow,
// subnormals, >19 significant digits, huge exponents, and alphabetic forms
// (`inf`/`infinity`/`nan`, or any malformed word) — falls back to the cold
// `parse::<f64/f32>()` wrappers, so semantics stay bit-exact with std. f32 and
// f64 keep separate fast paths: f32 call sites must round once from decimal,
// while `fs_parse_number` (compiled_style) deliberately uses parse_f64 + `as f32`
// for JS `Number()` + `Math.fround` double-rounding parity (M306 P1-1).

struct Scan {
    mantissa: u64,
    exp10: i32,
    negative: bool,
    too_long: bool,
}

fn scan_number(text: &str) -> Option<Scan> {
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let negative = if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
        let neg = bytes[i] == b'-';
        i += 1;
        neg
    } else {
        false
    };
    if i >= len {
        return None;
    }
    let mut mantissa = 0u64;
    let mut sig_digits = 0u32;
    let mut frac_digits = 0i32;
    let mut too_long = false;
    let mut saw_digit = false;
    while i < len {
        let c = bytes[i];
        if c.is_ascii_digit() {
            saw_digit = true;
            let d = (c - b'0') as u64;
            if sig_digits == 0 && d == 0 {
                // leading zero
            } else if sig_digits < 19 {
                mantissa = mantissa * 10 + d;
                sig_digits += 1;
            } else {
                too_long = true;
            }
            i += 1;
        } else {
            break;
        }
    }
    if i < len && bytes[i] == b'.' {
        i += 1;
        while i < len {
            let c = bytes[i];
            if c.is_ascii_digit() {
                saw_digit = true;
                frac_digits += 1;
                let d = (c - b'0') as u64;
                if sig_digits == 0 && d == 0 {
                    // leading fractional zero
                } else if sig_digits < 19 {
                    mantissa = mantissa * 10 + d;
                    sig_digits += 1;
                } else {
                    too_long = true;
                }
                i += 1;
            } else {
                break;
            }
        }
    }
    if !saw_digit {
        return None;
    }
    let mut exp = 0i32;
    if i < len && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        let exp_negative = if i < len && (bytes[i] == b'+' || bytes[i] == b'-') {
            let neg = bytes[i] == b'-';
            i += 1;
            neg
        } else {
            false
        };
        let exp_start = i;
        let mut acc = 0i32;
        while i < len && bytes[i].is_ascii_digit() {
            if acc < 100_000 {
                acc = acc * 10 + (bytes[i] - b'0') as i32;
            }
            i += 1;
        }
        if i == exp_start {
            return None;
        }
        exp = if exp_negative { -acc } else { acc };
    }
    if i != len {
        return None;
    }
    Some(Scan {
        mantissa,
        exp10: exp - frac_digits,
        negative,
        too_long,
    })
}

fn starts_with_word(text: &str) -> bool {
    let bytes = text.as_bytes();
    let idx = if matches!(bytes.first(), Some(b'+' | b'-')) { 1 } else { 0 };
    matches!(bytes.get(idx), Some(c) if c.is_ascii_alphabetic())
}

#[cold]
#[inline(never)]
fn parse_f64_slow(text: &str) -> Result<f64, ()> {
    text.parse::<f64>().map_err(|_| ())
}

#[cold]
#[inline(never)]
fn parse_f32_slow(text: &str) -> Result<f32, ()> {
    text.parse::<f32>().map_err(|_| ())
}

#[inline(never)]
pub(crate) fn parse_f64(text: &str) -> Result<f64, ()> {
    let Some(scan) = scan_number(text) else {
        if starts_with_word(text) {
            return parse_f64_slow(text);
        }
        return Err(());
    };
    if scan.mantissa == 0 {
        return Ok(if scan.negative { -0.0f64 } else { 0.0f64 });
    }
    if scan.too_long || scan.mantissa > (1u64 << 53) - 1 || scan.exp10 < -22 || scan.exp10 > 22 {
        return parse_f64_slow(text);
    }
    let mut scale = 1.0f64;
    let mut k = if scan.exp10 >= 0 { scan.exp10 } else { -scan.exp10 };
    while k > 0 {
        scale *= 10.0;
        k -= 1;
    }
    let m = scan.mantissa as f64;
    let value = if scan.exp10 >= 0 { m * scale } else { m / scale };
    Ok(if scan.negative { -value } else { value })
}

#[inline(never)]
pub(crate) fn parse_f32(text: &str) -> Result<f32, ()> {
    let Some(scan) = scan_number(text) else {
        if starts_with_word(text) {
            return parse_f32_slow(text);
        }
        return Err(());
    };
    if scan.mantissa == 0 {
        return Ok(if scan.negative { -0.0f32 } else { 0.0f32 });
    }
    if scan.too_long || scan.mantissa > (1u64 << 24) - 1 || scan.exp10 < -10 || scan.exp10 > 10 {
        return parse_f32_slow(text);
    }
    let mut scale = 1.0f32;
    let mut k = if scan.exp10 >= 0 { scan.exp10 } else { -scan.exp10 };
    while k > 0 {
        scale *= 10.0;
        k -= 1;
    }
    let m = scan.mantissa as f32;
    let value = if scan.exp10 >= 0 { m * scale } else { m / scale };
    Ok(if scan.negative { -value } else { value })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(s: &str) {
        match (parse_f32(s), s.parse::<f32>().map_err(|_| ())) {
            (Ok(a), Ok(b)) => assert_eq!(a.to_bits(), b.to_bits(), "f32 bits mismatch for {:?}", s),
            (Err(()), Err(())) => {}
            (a, b) => panic!("f32 ok/err mismatch for {:?}: got {:?} want {:?}", s, a, b),
        }
        match (parse_f64(s), s.parse::<f64>().map_err(|_| ())) {
            (Ok(a), Ok(b)) => assert_eq!(a.to_bits(), b.to_bits(), "f64 bits mismatch for {:?}", s),
            (Err(()), Err(())) => {}
            (a, b) => panic!("f64 ok/err mismatch for {:?}: got {:?} want {:?}", s, a, b),
        }
    }

    fn lcg(state: &mut u64) -> u64 {
        *state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        *state >> 33
    }

    #[test]
    fn numparse_matches_std_bit_exact() {
        let fixed = [
            "", "+", "-", ".", ".e5", "1.e", "1e", "1e+", "1e-", "1.", "1.e2", "1.e+2", "1.e-2",
            ".5", ".5e2", "0", "-0", "+0", "0.", ".0", "+.0", "-.0", "0.0", "-0.0", "0e999999999",
            "0e999999999999999999999", "-0e999999999999999999999", "0e-999999999999999999999",
            "0e2147483648", "0e18446744073709551616", "-0.0e-999999999999999999999",
            "0.000000000", "1", "12", "123456789", "1.5", "0.1", "0.2", "0.3", "0.7",
            "1.0000001", "1.0000000596046448", "1e39", "1e-50", "-1e-50", "1e308", "1e309",
            "1e-400", "5e-324", "1.7976931348623157e308", "2.2250738585072014e-308",
            "2.2250738585072011e-308", "4.9406564584124654e-324", "3.4028235e38", "3.4028236e38",
            "3.4028234663852886e38", "1.17549435e-38", "1.1754943508222875e-38", "1e-45", "1e10",
            "1e11", "1e22", "1e23", "1e-22", "1e-23", "1.0000000596046448deg",
            "0.123456789turn", "001", "000123.4500", "123.", ".00000123", "1.2300e+02",
            "1.2300E-02", "1e+0002", "1e-0002", "inf", "+inf", "-inf", "INFINITY", "-InFiNiTy",
            "nan", "NaN", "-nan", "+nan", "infi", "in", "nan()", " 1", "1 ", "1\r", "\t1", "1_0",
            "20px", "1fr", "auto", "normal", "0x10", "1,000", "1e--2", "1e+2", "1e-2", "1e2", "1E2",
            "1..2", "1.2.3", "--1", "++1", "+-1", "1e2e3", "0000e-999999999", "0000e999999999",
        ];
        for s in fixed { check(s); }

        let mut state = 0x9e3779b97f4a7c15u64;
        for _ in 0..120_000 {
            let mut s = String::new();
            let sign = match lcg(&mut state) % 4 { 0 => "-", 1 => "+", _ => "" };
            s.push_str(sign);
            let int_len = (lcg(&mut state) % 20) as usize;
            let frac_len = (lcg(&mut state) % 20) as usize;
            let first_nonzero = 4 + (lcg(&mut state) % 9) as u8;
            for _ in 0..int_len {
                let d = (lcg(&mut state) % 10) as u8;
                s.push((b'0' + if d == 0 && lcg(&mut state) % 8 == 0 { first_nonzero } else { d }) as char);
            }
            if frac_len > 0 || lcg(&mut state) % 3 == 0 {
                s.push('.');
                for _ in 0..frac_len {
                    s.push((b'0' + (lcg(&mut state) % 10) as u8) as char);
                }
            }
            if lcg(&mut state) % 2 == 0 {
                s.push(if lcg(&mut state) % 2 == 0 { 'e' } else { 'E' });
                if lcg(&mut state) % 2 == 0 { s.push(if lcg(&mut state) % 2 == 0 { '+' } else { '-' }); }
                let exp_len = 1 + (lcg(&mut state) % 4) as usize;
                for _ in 0..exp_len {
                    s.push((b'0' + (lcg(&mut state) % 10) as u8) as char);
                }
            }
            check(&s);
        }

        // Dense sweep of the fast-path domain for both widths.
        for exp in -13i32..=13 {
            for m in [1u64, 2, 3, 7, 9, 10, 15, 99, 123, 999, 1000, 12345, 99999, 1234567,
                9999999, 16777215, 16777216, 16777217, 9007199254740991, 9007199254740992,
                9007199254740993, 999999999999999, 1000000000000001] {
                let mut s = format!("{}e{}", m, exp);
                // Spot-check bit-exactness directly through the parser; values whose
                // mantissa exceeds the fast domain take the std fallback.
                check(&s);
                s = format!("{}e{}", m, exp + 9);
                check(&s);
            }
        }

        let charset = b"0123456789.eE+-infnaINFNA x";
        for _ in 0..80_000 {
            let len = (lcg(&mut state) % 14) as usize;
            let mut s = String::with_capacity(len);
            for _ in 0..len {
                let idx = (lcg(&mut state) as usize) % charset.len();
                s.push(charset[idx] as char);
            }
            check(&s);
        }
    }
}
