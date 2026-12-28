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
    frac_saturated: bool,
    exp_saturated: bool,
    frac_digits: i32,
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
    let mut frac_saturated = false;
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
                // Saturating count: a multi-GB fractional run must not
                // overflow i32 in debug builds. `frac_saturated` forces the
                // std fallback: a capped count can be compensated by a large
                // positive exponent back into the fast domain with a wrong
                // exp10 (true 10^-1000002 vs capped 10^-1), breaking
                // bit-exactness. `frac_digits` is also consulted directly:
                // a long-but-exact count (up to the 1_000_000 cap) reaches
                // the same wrong-exp10 window.
                if frac_digits < 1_000_000 { frac_digits += 1; } else { frac_saturated = true; }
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
    // M1229: frac_digits counts every fractional digit, including leading
    // zeros. A pathological literal like `0.` followed by ~2^31 zeros would
    // overflow the i32 counter in debug builds (panic). Saturate at a bound
    // far beyond any real exponent. The saturation flag forces the std
    // fallback: a capped count alone leaves `exp10 = exp - frac_digits`
    // very negative (out of fast domain), but a large positive `exp` can
    // compensate the capped count back into the fast domain with a wrong
    // exp10, breaking bit-exactness against std.
    let frac_digits = frac_digits.min(1_000_000);
    let mut exp = 0i32;
    let mut exp_saturated = false;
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
            } else {
                // Exponent digit run beyond the accumulator bound: `acc`
                // stops growing (saturates below 100_000), so `exp` is
                // wrong — a large fractional run can compensate the capped
                // value back into the fast domain with a wrong exp10,
                // breaking bit-exactness. Force the std fallback.
                exp_saturated = true;
            }
            i += 1;
        }
        if i == exp_start {
            return None;
        }
        // acc saturates below 100_000 in the loop, so negation is safe.
        exp = if exp_negative { -acc } else { acc };
    }
    if i != len {
        return None;
    }
    // exp is bounded by the saturating accumulator (|exp| < 100_000) and
    // frac_digits by the M1229 cap above, so this subtraction cannot
    // overflow i32 even in debug builds.
    Some(Scan {
        mantissa,
        exp10: exp - frac_digits,
        negative,
        too_long,
        frac_saturated,
        exp_saturated,
        frac_digits,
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
    if scan.frac_saturated || scan.exp_saturated || scan.frac_digits >= 2000 || scan.too_long || scan.mantissa > (1u64 << 53) - 1 || scan.exp10 < -22 || scan.exp10 > 22 {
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
    if scan.frac_saturated || scan.exp_saturated || scan.frac_digits >= 2000 || scan.too_long || scan.mantissa > (1u64 << 24) - 1 || scan.exp10 < -10 || scan.exp10 > 10 {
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

        // M1229: exponent accumulator saturates instead of overflowing.
        // `acc` stops growing at <100_000, so negation/subtraction stay in
        // i32 range and the values fall back to std (out of fast domain).
        for s in [
            "1e99999999999999999999", "1e-99999999999999999999",
            "1e2147483647", "1e-2147483648", "9.9e999999999",
            "0e999999999999999999999999999", "0e-99999999999999999999",
            "123e+0000000000000000000000002", "123e-0000000000000000000000002",
            "1e100000", "1e-100000", "2.5e9999999999999999999999",
        ] {
            check(s);
        }
        // M1229: long fractional runs. A zero mantissa short-circuits to
        // signed zero regardless of exponent; non-zero mantissas with many
        // fractional digits are out of the fast domain (frac_digits drives
        // exp10 far negative) and must match std bit-for-bit.
        {
            let mut zeros_frac = String::from("0.");
            zeros_frac.push_str(&"0".repeat(4096));
            check(&zeros_frac);
            let mut zeros_frac_exp = String::from("0.");
            zeros_frac_exp.push_str(&"0".repeat(4096));
            zeros_frac_exp.push_str("e999999999999");
            check(&zeros_frac_exp);
            let mut small_frac = String::from("0.");
            small_frac.push_str(&"0".repeat(64));
            small_frac.push('1');
            check(&small_frac);
            let mut long_frac = String::from("1.");
            long_frac.push_str(&"3".repeat(512));
            check(&long_frac);
            let mut long_int = "1".repeat(400);
            long_int.push_str("e-400");
            check(&long_int);
        }
        // M1229 fresh-review P2-1: compensating-exponent literals past the
        // 1_000_000 frac_digits cap. A large positive exponent can offset the
        // capped count back into the fast domain with a wrong exp10 (true
        // 10^-1000002 = 0.0 vs capped 10^-1 = 0.1); the frac_saturated flag
        // forces std fallback so bit-exactness vs std holds. check() asserts
        // both widths.
        {
            let mut comp = String::from("0.");
            comp.push_str(&"0".repeat(2_000_000));
            comp.push_str("1e999999");
            check(&comp);
            let mut comp_f64 = String::from("0.");
            comp_f64.push_str(&"0".repeat(2_000_000));
            comp_f64.push_str("1e999980");
            check(&comp_f64);
            let mut comp_neg = String::from("1.");
            comp_neg.push_str(&"3".repeat(2_000_000));
            comp_neg.push_str("e-999999");
            check(&comp_neg);
            let mut comp_zero = String::from("0.");
            comp_zero.push_str(&"0".repeat(2_000_000));
            comp_zero.push_str("e999999");
            check(&comp_zero);
        }
        // M1229 rework round 3 (rev-rust-m1229-r2-rbj P2-1 residual): the
        // round-2 frac_saturated flag only covers runs past the 1_000_000
        // cap. Two sibling vectors still took the fast path with a wrong
        // exp10: (1) exponent-accumulator saturation (`1e9999999` saturates
        // to 999999) with a sub-cap fractional run, and (2) an exact-cap
        // fractional run (frac_digits == 1_000_000, flag unset, exp exact).
        // Both are ~1e6-digit literals whose true value is 0.0; std returns
        // 0.0 while the fast path computed 1.0 / 0.1. The fix forces the
        // std fallback on exponent saturation and on long fractional runs
        // (frac_digits >= 2000 — std's exact-parse input cap is ~650k
        // digits, probe-verified, so 2000 stays far below it).
        {
            let mut exp_sat = String::from("0.");
            exp_sat.push_str(&"0".repeat(999_998));
            exp_sat.push_str("1e9999999");
            check(&exp_sat);
            let mut exact_cap = String::from("0.");
            exact_cap.push_str(&"0".repeat(999_999));
            exact_cap.push_str("1e999999");
            check(&exact_cap);
            // Multi-digit mantissa at the same scale, and a sub-cap
            // fractional run compensated by an exact large exponent.
            let mut exact_cap_b = String::from("0.");
            exact_cap_b.push_str(&"0".repeat(999_997));
            exact_cap_b.push_str("123e999998");
            check(&exact_cap_b);
            let mut sub_cap_comp = String::from("0.");
            sub_cap_comp.push_str(&"0".repeat(999_998));
            sub_cap_comp.push_str("1e999999");
            check(&sub_cap_comp);
            // Boundary controls just below the long-run fallback: these
            // stay on the fast path and must still match std bit-exactly
            // (1999 and 2000 fractional digits, compensated to 0.1).
            let mut below_run = String::from("0.");
            below_run.push_str(&"0".repeat(1998));
            below_run.push_str("1e1998");
            check(&below_run);
            let mut at_run = String::from("0.");
            at_run.push_str(&"0".repeat(1999));
            at_run.push_str("1e1999");
            check(&at_run);
            // Negative-exponent saturation with a sub-cap fractional run:
            // capped exp10 (-999999) stays out of the fast domain either way.
            let mut neg_exp_sat = String::from("0.");
            neg_exp_sat.push_str(&"0".repeat(999_998));
            neg_exp_sat.push_str("1e-9999999");
            check(&neg_exp_sat);
            // Zero mantissa still short-circuits to signed zero.
            let mut zero_exp_sat = String::from("0.");
            zero_exp_sat.push_str(&"0".repeat(999_998));
            zero_exp_sat.push_str("e9999999");
            check(&zero_exp_sat);
            // Exponent saturation at the cap scale: `1e9999999` saturates
            // to 999999 and the fractional run compensates into the fast
            // domain (exp10 = -1 / 0). With the current thresholds this
            // window is already covered by the long-run fallback above
            // (an in-domain capped exp10 requires frac_digits ~ 1e6); the
            // exp_saturated flag is defense-in-depth so the guard survives
            // any future widening of the long-run threshold.
            let mut exp_sat_cap = String::from("0.");
            exp_sat_cap.push_str(&"0".repeat(999_999));
            exp_sat_cap.push_str("1e9999999");
            check(&exp_sat_cap);
            let mut exp_sat_cap_b = String::from("0.");
            exp_sat_cap_b.push_str(&"0".repeat(999_990));
            exp_sat_cap_b.push_str(&format!("1e{}", 999_999 + 8));
            check(&exp_sat_cap_b);
        }
        // M1229: multi-byte UTF-8 / non-ASCII must never panic on byte
        // slicing. scan_number works on bytes; the sign/word checks use
        // `get`, so arbitrary valid UTF-8 (and these fixtures) are safe.
        for s in [
            "é", "1é", "é1", "+é2", "-é", "1.5é", "１２３", ".５", "1e٣",
            "\u{200b}1", "1\u{00a0}", "infé", "nané", "π", "-π", "+πe2",
            "1.5e2é", "…", "1…2", "12ß", "４.５",
        ] {
            check(s);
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
