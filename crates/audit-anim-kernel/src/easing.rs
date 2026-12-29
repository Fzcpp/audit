//! CSS Easing Functions Level 1 port of `src/transition/easing.mjs`
//! (`linear`, the five bezier keywords, `cubic-bezier()`, `steps()` with all
//! six step positions) used by animation and transition sampling.
//!
//! `evaluate_timing_function` mirrors the JS `evaluateTimingFunction`:
//! non-finite progress -> `None`; empty/whitespace spec -> `ease`;
//! unrecognized spec -> `None`; otherwise evaluate and require a finite
//! result. The cubic-bezier solver mirrors the JS unit-bezier (mirrored
//! half-range solve, bracket tolerance from the y Lipschitz bound, bracketed
//! Newton-Raphson with bisection fallback, endpoint tangent extension).

pub const EASING_LINEAR: u32 = 1;
pub const EASING_CUBIC_BEZIER: u32 = 2;
pub const EASING_STEPS: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Easing {
    Linear,
    CubicBezier { x1: f64, y1: f64, x2: f64, y2: f64 },
    Steps { count: u32, position: StepPosition },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepPosition {
    JumpStart,
    JumpEnd,
    JumpNone,
    JumpBoth,
    Start,
    End,
}

impl StepPosition {
    fn from_token(token: &str) -> Option<StepPosition> {
        match token {
            "jump-start" => Some(StepPosition::JumpStart),
            "jump-end" => Some(StepPosition::JumpEnd),
            "jump-none" => Some(StepPosition::JumpNone),
            "jump-both" => Some(StepPosition::JumpBoth),
            "start" => Some(StepPosition::Start),
            "end" => Some(StepPosition::End),
            _ => None,
        }
    }
}

fn is_js_number_token(text: &str) -> bool {
    let b = text.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0usize;
    if b[i] == b'+' || b[i] == b'-' {
        i += 1;
    }
    let int_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let had_int = i > int_start;
    let mut had_frac = false;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        had_frac = i > frac_start;
    }
    if !had_int && !had_frac {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return false;
        }
    }
    i == b.len()
}

fn parse_finite_number(text: &str) -> Option<f64> {
    let t = text.trim();
    if !is_js_number_token(t) {
        return None;
    }
    let v: f64 = t.parse().ok()?;
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

/// Split on top-level commas (paren and quote aware). Returns `None` on
/// unbalanced quotes/parentheses, matching JS `splitTopLevelList` throwing.
pub fn split_top_level_list(value: &str, separator: char) -> Option<Vec<String>> {
    let chars: Vec<char> = value.chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut depth: i32 = 0;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth < 0 {
                return None;
            }
        } else if ch == separator && depth == 0 {
            parts.push(chars[start..i].iter().collect::<String>().trim().to_string());
            start = i + 1;
        }
        i += 1;
    }
    if quote.is_some() || depth != 0 {
        return None;
    }
    parts.push(chars[start..].iter().collect::<String>().trim().to_string());
    Some(parts)
}

/// Parse one CSS easing token exactly like `parseEasing`/`isEasingToken`.
pub fn parse_easing(spec: &str) -> Option<Easing> {
    let text = spec.trim();
    let lower = text.to_lowercase();
    match lower.as_str() {
        "linear" => return Some(Easing::Linear),
        "ease" => return Some(Easing::CubicBezier { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1.0 }),
        "ease-in" => return Some(Easing::CubicBezier { x1: 0.42, y1: 0.0, x2: 1.0, y2: 1.0 }),
        "ease-out" => return Some(Easing::CubicBezier { x1: 0.0, y1: 0.0, x2: 0.58, y2: 1.0 }),
        "ease-in-out" => return Some(Easing::CubicBezier { x1: 0.42, y1: 0.0, x2: 0.58, y2: 1.0 }),
        "step-start" => {
            return Some(Easing::Steps { count: 1, position: StepPosition::Start })
        }
        "step-end" => return Some(Easing::Steps { count: 1, position: StepPosition::End }),
        _ => {}
    }
    let open = text.find('(')?;
    if !text.ends_with(')') {
        return None;
    }
    let name = text[..open].trim().to_lowercase();
    let body = &text[open + 1..text.len() - 1];
    if name == "cubic-bezier" {
        let args = split_top_level_list(body, ',')?;
        if args.len() != 4 {
            return None;
        }
        let nums: Vec<f64> = args.iter().map(|a| parse_finite_number(a)).collect::<Option<Vec<_>>>()?;
        let (x1, y1, x2, y2) = (nums[0], nums[1], nums[2], nums[3]);
        if !(0.0..=1.0).contains(&x1) || !(0.0..=1.0).contains(&x2) {
            return None;
        }
        return Some(Easing::CubicBezier { x1, y1, x2, y2 });
    }
    if name == "steps" {
        let args = split_top_level_list(body, ',')?;
        if args.is_empty() || args.len() > 2 || args[0].is_empty() || (args.len() == 2 && args[1].is_empty()) {
            return None;
        }
        let digits = args[0].strip_prefix('+').unwrap_or(&args[0]);
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let count: u32 = digits.parse().ok()?;
        if count < 1 {
            return None;
        }
        let position = if args.len() == 2 {
            StepPosition::from_token(&args[1].to_lowercase())?
        } else {
            StepPosition::End
        };
        if position == StepPosition::JumpNone && count < 2 {
            return None;
        }
        return Some(Easing::Steps { count, position });
    }
    None
}

pub fn is_easing_token(spec: &str) -> bool {
    parse_easing(spec).is_some()
}

fn clean_num(v: f64) -> f64 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

fn evaluate_cubic_bezier(x1: f64, y1: f64, x2: f64, y2: f64, progress: f64) -> f64 {
    if progress == 0.0 {
        return 0.0;
    }
    if progress == 1.0 {
        return 1.0;
    }
    let identity = x1 == y1 && x2 == y2;
    if identity {
        return progress;
    }
    let mut neg_slope = 0.0f64;
    if x1 > 0.0 {
        neg_slope = y1 / x1;
    } else if y1 == 0.0 && x2 > 0.0 {
        neg_slope = y2 / x2;
    } else if y1 == 0.0 && y2 == 0.0 {
        neg_slope = 1.0;
    }
    let mut pos_slope = 0.0f64;
    if x2 < 1.0 {
        pos_slope = (1.0 - y2) / (1.0 - x2);
    } else if y2 == 1.0 && x1 < 1.0 {
        pos_slope = (1.0 - y1) / (1.0 - x1);
    } else if y2 == 1.0 && y1 == 1.0 {
        pos_slope = 1.0;
    }
    if progress < 0.0 {
        return if neg_slope == 0.0 { 0.0 } else { neg_slope * progress };
    }
    if progress > 1.0 {
        return if pos_slope == 0.0 { 1.0 } else { 1.0 + pos_slope * (progress - 1.0) };
    }

    let cx = 3.0 * x1;
    let bx = 3.0 * (x2 - x1) - cx;
    let ax = 1.0 - cx - bx;
    let mcx = 3.0 * (1.0 - x2);
    let mbx = 3.0 * ((1.0 - x1) - (1.0 - x2)) - mcx;
    let max_ = 1.0 - mcx - mbx;
    let m_slope_a = 3.0 * max_;
    let m_slope_b = 2.0 * mbx;
    let d_slope_a = 3.0 * ax;
    let d_slope_b = 2.0 * bx;

    let sample_y = |t: f64| -> f64 {
        let omt = 1.0 - t;
        3.0 * omt * omt * t * y1 + 3.0 * omt * t * t * y2 + t * t * t
    };
    let sample_mirrored_y = |s: f64| -> f64 {
        let oms = 1.0 - s;
        oms * oms * oms + 3.0 * oms * oms * s * y2 + 3.0 * oms * s * s * y1
    };

    let max_dy_dt = 3.0 * (y1.abs().max((y2 - y1).abs()).max((1.0 - y2).abs()));
    let bracket_tol = if max_dy_dt.is_finite() && max_dy_dt > 0.0 {
        (1e-11 / max_dy_dt).min(1e-11).max(1e-16)
    } else {
        1e-12
    };

    let mirrored = progress >= 0.5;
    let target = if mirrored { 1.0 - progress } else { progress };
    let mut low = 0.0f64;
    let mut high = 1.0f64;
    let mut t = target;

    if mirrored {
        for _ in 0..64 {
            let value = ((max_ * t + mbx) * t + mcx) * t;
            if value == target {
                return sample_mirrored_y(t);
            }
            if value < target {
                low = t;
            } else {
                high = t;
            }
            if high - low <= bracket_tol {
                let mid = (low + high) * 0.5;
                return sample_mirrored_y(mid);
            }
            let slope = (m_slope_a * t + m_slope_b) * t + mcx;
            let mut next = f64::NAN;
            if slope > 1e-14 {
                let candidate = t - (value - target) / slope;
                if candidate > low && candidate < high {
                    next = candidate;
                }
            }
            if !(next >= low && next <= high) {
                next = (low + high) * 0.5;
            }
            t = next;
        }
        let mid = (low + high) * 0.5;
        return sample_mirrored_y(mid);
    }
    for _ in 0..64 {
        let value = ((ax * t + bx) * t + cx) * t;
        if value == target {
            return sample_y(t);
        }
        if value < target {
            low = t;
        } else {
            high = t;
        }
        if high - low <= bracket_tol {
            let mid = (low + high) * 0.5;
            return sample_y(mid);
        }
        let slope = (d_slope_a * t + d_slope_b) * t + cx;
        let mut next = f64::NAN;
        if slope > 1e-14 {
            let candidate = t - (value - target) / slope;
            if candidate > low && candidate < high {
                next = candidate;
            }
        }
        if !(next >= low && next <= high) {
            next = (low + high) * 0.5;
        }
        t = next;
    }
    let mid = (low + high) * 0.5;
    sample_y(mid)
}

fn evaluate_steps(count: u32, position: StepPosition, progress: f64) -> f64 {
    if !progress.is_finite() {
        return if progress > 0.0 { 1.0 } else { 0.0 };
    }
    let n = count as f64;
    let kind_none = position == StepPosition::JumpNone;
    let kind_both = position == StepPosition::JumpBoth;
    let jumps = if kind_none {
        n - 1.0
    } else if kind_both {
        n + 1.0
    } else {
        n
    };
    let increments_on_start = matches!(position, StepPosition::JumpStart | StepPosition::Start | StepPosition::JumpBoth);
    let scaled = progress * n;
    if increments_on_start {
        let mut current_step = scaled.floor() + 1.0;
        if progress >= 0.0 && current_step < 0.0 {
            current_step = 0.0;
        }
        if progress <= 1.0 && current_step > jumps {
            current_step = jumps;
        }
        current_step / jumps
    } else {
        let mut current_step = scaled.floor();
        if progress >= 0.0 && current_step < 0.0 {
            current_step = 0.0;
        }
        if progress <= 1.0 && current_step > jumps {
            current_step = jumps;
        }
        current_step / jumps
    }
}

pub fn evaluate_easing(easing: &Easing, progress: f64) -> f64 {
    match *easing {
        Easing::Linear => progress,
        Easing::CubicBezier { x1, y1, x2, y2 } => clean_num(evaluate_cubic_bezier(x1, y1, x2, y2, progress)),
        Easing::Steps { count, position } => clean_num(evaluate_steps(count, position, progress)),
    }
}

/// `evaluateTimingFunction(spec, progress)` from `src/air-style/values.mjs`:
/// missing/empty spec means `ease`; unrecognized spec or non-finite progress
/// returns `None`.
pub fn evaluate_timing_function(spec: &str, progress: f64) -> Option<f64> {
    if !progress.is_finite() {
        return None;
    }
    let trimmed = spec.trim();
    let easing = if trimmed.is_empty() {
        Easing::CubicBezier { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1.0 }
    } else {
        parse_easing(trimmed)?
    };
    let out = evaluate_easing(&easing, progress);
    if out.is_finite() {
        Some(out)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keywords_and_endpoints() {
        assert_eq!(evaluate_timing_function("linear", 0.25), Some(0.25));
        assert_eq!(evaluate_timing_function("ease", 0.0), Some(0.0));
        assert_eq!(evaluate_timing_function("ease", 1.0), Some(1.0));
        assert!((evaluate_timing_function("ease", 0.5).unwrap() - 0.8024033875848567).abs() < 1e-12);
        assert_eq!(evaluate_timing_function("", 0.5).unwrap(), evaluate_timing_function("ease", 0.5).unwrap());
        assert_eq!(evaluate_timing_function("bogus", 0.5), None);
        assert_eq!(evaluate_timing_function("linear", f64::NAN), None);
    }

    #[test]
    fn cubic_bezier_matches_js() {
        assert!((evaluate_timing_function("cubic-bezier(0.42, 0, 0.58, 1)", 0.5).unwrap() - 0.5).abs() < 1e-12);
        assert!((evaluate_timing_function("cubic-bezier(0.1, 0.7, 1.0, 0.1)", 0.3).unwrap() - 0.3691563212492414).abs() < 1e-12);
        assert!((evaluate_timing_function("cubic-bezier(0, 0.5, 1, 0.5)", 0.25).unwrap() - 0.36452773349960454).abs() < 1e-12);
        assert_eq!(evaluate_timing_function("cubic-bezier(1.2, 0, 0, 1)", 0.5), None);
    }

    #[test]
    fn steps_semantics() {
        let step_start = evaluate_timing_function("step-start", 0.0).unwrap();
        assert_eq!(step_start, 1.0);
        let step_end = evaluate_timing_function("step-end", 0.0).unwrap();
        assert_eq!(step_end, 0.0);
        let s = evaluate_timing_function("steps(4, jump-start)", 0.0).unwrap();
        assert_eq!(s, 0.25);
        let s = evaluate_timing_function("steps(4, jump-both)", 1.0).unwrap();
        assert_eq!(s, 1.0);
        let s = evaluate_timing_function("steps(4, jump-none)", 0.5).unwrap();
        assert_eq!(s, 2.0 / 3.0);
        assert_eq!(evaluate_timing_function("steps(1, jump-none)", 0.5), None);
        assert_eq!(evaluate_timing_function("steps(0)", 0.5), None);
        let s = evaluate_timing_function("steps(4, end)", 0.25).unwrap();
        assert_eq!(s, 0.25);
    }
}
