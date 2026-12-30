//! Port of the stateful transition registry from `src/air-runtime/render-plan.mjs`:
//! `captureTransitionComputed`, `sampleTransitionTrack`, `mixTransitionValue`,
//! `findTransitionSpec`, `createTransitionRegistry().advance` and
//! `pruneUnvisited` (pruned by node_id set per M199 §6).
//!
//! Entries are keyed by `(node_id, pseudo)` and persist across
//! `air_anim_sample` calls within a session. Each visit captures the static
//! computed values, diffs them against the previous snapshot, starts or
//! retargets tracks matched by the after-change style's transition records,
//! samples running tracks at `now_ms`, and drops settled tracks. Transitions
//! composite after animations: overrides are applied on top of the
//! animation-sampled style.

use std::collections::{BTreeMap, BTreeSet};

use crate::anim::{EasingSpec, TransitionSpec};
use crate::sample::{mix_animated_colors, AnimOverrides};
use crate::style_row::{RuntimeShadowLayer, StyleStatic, IDENTITY_MATRIX};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum TransKind {
    Opacity = 0,
    Transform = 1,
    Color = 2,
    BgColor = 3,
    BorderColor = 4,
    BorderWidth = 5,
    BorderStyle = 6,
    Radius = 7,
    Visibility = 8,
    Shadow = 9,
}

pub const TRANSITION_KINDS: [TransKind; 10] = [
    TransKind::Opacity,
    TransKind::Transform,
    TransKind::Color,
    TransKind::BgColor,
    TransKind::BorderColor,
    TransKind::BorderWidth,
    TransKind::BorderStyle,
    TransKind::Radius,
    TransKind::Visibility,
    TransKind::Shadow,
];

impl TransKind {
    pub fn index(self) -> usize {
        self as usize
    }

    fn from_index(index: usize) -> TransKind {
        TRANSITION_KINDS[index]
    }

    fn aliases(self) -> &'static [&'static str] {
        match self {
            TransKind::Opacity => &["opacity"],
            TransKind::Transform => &["transform"],
            TransKind::Color => &["color"],
            TransKind::BgColor => &["background-color", "background"],
            TransKind::BorderColor => &[
                "border-color",
                "border",
                "border-top-color",
                "border-right-color",
                "border-bottom-color",
                "border-left-color",
                "border-top",
                "border-right",
                "border-bottom",
                "border-left",
            ],
            TransKind::BorderWidth => &[
                "border-width",
                "border",
                "border-top-width",
                "border-right-width",
                "border-bottom-width",
                "border-left-width",
                "border-top",
                "border-right",
                "border-bottom",
                "border-left",
            ],
            TransKind::BorderStyle => &[
                "border-style",
                "border",
                "border-top-style",
                "border-right-style",
                "border-bottom-style",
                "border-left-style",
                "border-top",
                "border-right",
                "border-bottom",
                "border-left",
            ],
            TransKind::Radius => &["border-radius"],
            TransKind::Visibility => &["visibility"],
            TransKind::Shadow => &["box-shadow"],
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum TransValue {
    Number(f64),
    Transform([f64; 6]),
    Color([f64; 4]),
    BorderStyle(u32),
    Visibility(u32),
    Radius([f64; 4]),
    Shadow(Vec<RuntimeShadowLayer>),
}

impl TransValue {
    fn clone_for(&self, kind: TransKind) -> TransValue {
        let _ = kind;
        self.clone()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Computed {
    /// Indexed by `TransKind::index()` (10 values).
    pub values: Vec<TransValue>,
}

fn clamp01(v: f64) -> f64 {
    if v.is_nan() || v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

/// Capture the paint-relevant computed values of a static style (mirrors
/// `captureTransitionComputed`). Every endpoint is owned (no aliasing).
pub fn capture_computed(style: &StyleStatic) -> Computed {
    Computed {
        values: vec![
            TransValue::Number(clamp01(style.opacity)),
            TransValue::Transform(style.transform),
            TransValue::Color(style.color),
            TransValue::Color(style.bg_color),
            TransValue::Color(style.border_color),
            TransValue::Number(style.border_width.max(0.0)),
            TransValue::BorderStyle(style.border_style),
            TransValue::Radius(style.radius),
            TransValue::Visibility(style.visibility),
            TransValue::Shadow(style.shadow_box.clone()),
        ],
    }
}

fn shadows_equal(a: &[RuntimeShadowLayer], b: &[RuntimeShadowLayer]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    for (x, y) in a.iter().zip(b.iter()) {
        if x.x != y.x || x.y != y.y || x.blur != y.blur || x.spread != y.spread || x.inset != y.inset {
            return false;
        }
        for i in 0..4 {
            if x.color[i] != y.color[i] {
                return false;
            }
        }
    }
    true
}

fn values_equal(kind: TransKind, a: &TransValue, b: &TransValue) -> bool {
    match (kind, a, b) {
        (TransKind::Shadow, TransValue::Shadow(x), TransValue::Shadow(y)) => shadows_equal(x, y),
        (_, TransValue::Transform(x), TransValue::Transform(y)) => x == y,
        (_, TransValue::Color(x), TransValue::Color(y)) => x == y,
        (_, TransValue::Radius(x), TransValue::Radius(y)) => x == y,
        (_, TransValue::Number(x), TransValue::Number(y)) => x == y,
        (_, TransValue::BorderStyle(x), TransValue::BorderStyle(y)) => x == y,
        (_, TransValue::Visibility(x), TransValue::Visibility(y)) => x == y,
        _ => false,
    }
}

#[derive(Debug, Clone)]
struct Track {
    from: TransValue,
    to: TransValue,
    start_time_ms: f64,
    duration_ms: f64,
    delay_ms: f64,
    easing: EasingSpec,
}

#[derive(Debug, Clone)]
struct Entry {
    computed: Vec<TransValue>,
    tracks: BTreeMap<u8, Track>,
}

#[derive(Debug, Clone, PartialEq)]
struct Spec {
    duration_ms: f64,
    delay_ms: f64,
    easing: EasingSpec,
}

fn find_transition_spec(records: Option<&[TransitionSpec]>, kind: TransKind) -> Option<Spec> {
    let records = records?;
    let aliases = kind.aliases();
    let mut matched: Option<&TransitionSpec> = None;
    for record in records {
        let property = record.property.trim().to_lowercase();
        if property.is_empty() || property == "none" {
            continue;
        }
        if property != "all" && !aliases.contains(&property.as_str()) {
            continue;
        }
        matched = Some(record);
    }
    let record = matched?;
    let duration_sec = record.duration;
    let delay_sec = record.delay;
    let duration_ms = if duration_sec.is_finite() && duration_sec > 0.0 {
        duration_sec * 1000.0
    } else {
        0.0
    };
    let delay_ms = if delay_sec.is_finite() { delay_sec * 1000.0 } else { 0.0 };
    Some(Spec { duration_ms, delay_ms, easing: record.easing.clone() })
}

fn discrete_pick(kind: TransKind, from: &TransValue, to: &TransValue, f: f64) -> TransValue {
    let chosen = if f < 0.5 { from } else { to };
    chosen.clone_for(kind)
}

fn mix_transition_value(kind: TransKind, from: &TransValue, to: &TransValue, f: f64) -> TransValue {
    let fraction = if f.is_finite() { f } else { 0.0 };
    match (kind, from, to) {
        (TransKind::Opacity, TransValue::Number(a), TransValue::Number(b)) => {
            TransValue::Number(clamp01(a + (b - a) * fraction))
        }
        (TransKind::BorderWidth, TransValue::Number(a), TransValue::Number(b)) => {
            TransValue::Number((a + (b - a) * fraction).max(0.0))
        }
        (TransKind::Color | TransKind::BgColor | TransKind::BorderColor, TransValue::Color(a), TransValue::Color(b)) => {
            TransValue::Color(mix_animated_colors(*a, *b, fraction))
        }
        (TransKind::Transform, TransValue::Transform(a), TransValue::Transform(b)) => {
            let mut out = [0.0f64; 6];
            for i in 0..6 {
                out[i] = a[i] + (b[i] - a[i]) * fraction;
            }
            TransValue::Transform(out)
        }
        (TransKind::Radius, TransValue::Radius(a), TransValue::Radius(b)) => {
            let mut out = [0.0f64; 4];
            for i in 0..4 {
                out[i] = (a[i] + (b[i] - a[i]) * fraction).max(0.0);
            }
            TransValue::Radius(out)
        }
        (TransKind::BorderStyle, TransValue::BorderStyle(a), TransValue::BorderStyle(b)) => {
            TransValue::BorderStyle(if fraction < 0.5 { *a } else { *b })
        }
        (TransKind::Visibility, TransValue::Visibility(a), TransValue::Visibility(b)) => {
            // CSS visibility rule: any visible endpoint stays visible.
            if *a == 0 || *b == 0 {
                TransValue::Visibility(0)
            } else {
                TransValue::Visibility(if fraction < 0.5 { *a } else { *b })
            }
        }
        (TransKind::Shadow, TransValue::Shadow(a), TransValue::Shadow(b)) => {
            match mix_shadow_layers(a, b, fraction, false) {
                Some(mixed) => TransValue::Shadow(mixed),
                None => TransValue::Shadow(mix_shadow_layers(a, b, fraction, true).unwrap_or_default()),
            }
        }
        _ => discrete_pick(kind, from, to, fraction),
    }
}

fn mix_shadow_layers(
    a: &[RuntimeShadowLayer],
    b: &[RuntimeShadowLayer],
    f: f64,
    discrete: bool,
) -> Option<Vec<RuntimeShadowLayer>> {
    if discrete {
        let chosen = if f < 0.5 { a } else { b };
        return Some(chosen.to_vec());
    }
    let n = a.len().max(b.len());
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let sa = a.get(i);
        let sb = b.get(i);
        let pa = match sa {
            Some(l) => l.clone(),
            None => RuntimeShadowLayer {
                x: 0.0,
                y: 0.0,
                blur: 0.0,
                spread: 0.0,
                color: [0.0, 0.0, 0.0, 0.0],
                inset: sb.map(|l| l.inset).unwrap_or(false),
            },
        };
        let pb = match sb {
            Some(l) => l.clone(),
            None => RuntimeShadowLayer {
                x: 0.0,
                y: 0.0,
                blur: 0.0,
                spread: 0.0,
                color: [0.0, 0.0, 0.0, 0.0],
                inset: sa.map(|l| l.inset).unwrap_or(false),
            },
        };
        if pa.inset != pb.inset {
            return None;
        }
        out.push(RuntimeShadowLayer {
            x: pa.x + (pb.x - pa.x) * f,
            y: pa.y + (pb.y - pa.y) * f,
            blur: (pa.blur + (pb.blur - pa.blur) * f).max(0.0),
            spread: pa.spread + (pb.spread - pa.spread) * f,
            color: mix_animated_colors(pa.color, pb.color, f),
            inset: pa.inset,
        });
    }
    Some(out)
}

fn sample_transition_track(kind: TransKind, track: &Track, now_ms: f64) -> (TransValue, bool) {
    let elapsed = now_ms - track.start_time_ms - track.delay_ms;
    if !(elapsed > 0.0) {
        return (track.from.clone(), false);
    }
    if elapsed >= track.duration_ms {
        return (track.to.clone(), true);
    }
    let progress = if track.duration_ms > 0.0 { elapsed / track.duration_ms } else { 1.0 };
    let eased = match track.easing.evaluate(progress) {
        Some(v) if v.is_finite() => v,
        _ => progress,
    };
    match kind {
        TransKind::Visibility => {
            if eased == 0.0 {
                return (track.from.clone(), false);
            }
            let visible = match (&track.from, &track.to) {
                (TransValue::Visibility(a), TransValue::Visibility(b)) => *a == 0 || *b == 0,
                _ => false,
            };
            if visible {
                return (TransValue::Visibility(0), false);
            }
            let chosen = if eased < 0.5 { &track.from } else { &track.to };
            (chosen.clone(), false)
        }
        TransKind::BorderStyle => {
            let chosen = if eased < 0.5 { &track.from } else { &track.to };
            (chosen.clone(), false)
        }
        _ => (mix_transition_value(kind, &track.from, &track.to, eased), false),
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AdvanceResult {
    pub overrides: Vec<(TransKind, TransValue)>,
    pub running_count: u32,
    pub track_count: u32,
    pub started_count: u32,
    pub retargeted_count: u32,
    pub settled_count: u32,
}

#[derive(Debug, Clone, Default)]
pub struct TransitionRegistry {
    entries: BTreeMap<(i32, u32), Entry>,
}

impl TransitionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    /// Advance one `(node_id, pseudo)` entry at `now_ms` (startMs 0). The
    /// first visit adopts the baseline snapshot and returns no overrides.
    /// Returns both animation and transition overrides in `overrides`.
    pub fn advance(
        &mut self,
        key: (i32, u32),
        computed: &Computed,
        transition_records: Option<&[TransitionSpec]>,
        now_ms: f64,
    ) -> AdvanceResult {
        if computed.values.len() != TRANSITION_KINDS.len() {
            return AdvanceResult::default();
        }
        if !self.entries.contains_key(&key) {
            self.entries.insert(
                key,
                Entry { computed: computed.values.clone(), tracks: BTreeMap::new() },
            );
            return AdvanceResult::default();
        }
        let entry = self.entries.get_mut(&key).unwrap();
        let mut result = AdvanceResult::default();

        // Settle elapsed tracks; keep active values at now_ms for retargeting.
        let mut active_values: BTreeMap<u8, TransValue> = BTreeMap::new();
        if !entry.tracks.is_empty() {
            let keys: Vec<u8> = entry.tracks.keys().copied().collect();
            for k in keys {
                let track = &entry.tracks[&k];
                let (value, settled) = sample_transition_track(TransKind::from_index(k as usize), track, now_ms);
                if settled {
                    entry.tracks.remove(&k);
                    result.settled_count += 1;
                } else {
                    active_values.insert(k, value);
                }
            }
        }

        for kind in TRANSITION_KINDS {
            let idx = kind.index();
            let after = &computed.values[idx];
            if values_equal(kind, &entry.computed[idx], after) {
                continue;
            }
            let spec = find_transition_spec(transition_records, kind);
            let key_byte = idx as u8;
            let had_active = entry.tracks.contains_key(&key_byte);
            match spec {
                Some(spec) if spec.duration_ms > 0.0 => {
                    let from = if had_active {
                        match active_values.get(&key_byte) {
                            Some(v) => v.clone(),
                            None => {
                                let track = &entry.tracks[&key_byte];
                                sample_transition_track(kind, track, now_ms).0
                            }
                        }
                    } else {
                        entry.computed[idx].clone()
                    };
                    if had_active {
                        result.retargeted_count += 1;
                    } else {
                        result.started_count += 1;
                    }
                    entry.tracks.insert(
                        key_byte,
                        Track {
                            from,
                            to: after.clone(),
                            start_time_ms: now_ms,
                            duration_ms: spec.duration_ms,
                            delay_ms: spec.delay_ms,
                            easing: spec.easing,
                        },
                    );
                }
                _ => {
                    if had_active {
                        result.settled_count += 1;
                    }
                    entry.tracks.remove(&key_byte);
                }
            }
            entry.computed[idx] = after.clone();
        }

        let track_keys: Vec<u8> = entry.tracks.keys().copied().collect();
        for k in track_keys {
            let kind = TransKind::from_index(k as usize);
            let (value, settled) = {
                let track = &entry.tracks[&k];
                sample_transition_track(kind, track, now_ms)
            };
            if settled {
                entry.tracks.remove(&k);
                result.settled_count += 1;
            } else {
                result.overrides.push((kind, value));
            }
        }
        result.track_count = entry.tracks.len() as u32;
        result.running_count = if entry.tracks.is_empty() { 0 } else { 1 };
        result
    }

    /// `pruneUnvisited(seen)`: drop every entry whose node_id is not in the
    /// visited set.
    pub fn prune_by_node_ids(&mut self, seen: &BTreeSet<i32>) {
        self.entries.retain(|(node_id, _), _| seen.contains(node_id));
    }

    /// Snapshot of the active transition tracks for one `(node_id, pseudo)`
    /// entry, ordered by `TransKind::index()` (the order active tracks are
    /// stored). Used by the `anim-v2` metadata block so callers can rebuild
    /// `inspect().tracks` without re-sampling.
    pub fn tracks_snapshot(&self, key: (i32, u32)) -> Vec<TrackSnapshot> {
        let entry = match self.entries.get(&key) {
            Some(e) => e,
            None => return Vec::new(),
        };
        entry
            .tracks
            .iter()
            .map(|(&k, track)| TrackSnapshot {
                kind: TransKind::from_index(k as usize),
                from: track.from.clone(),
                to: track.to.clone(),
                start_time_ms: track.start_time_ms,
                duration_ms: track.duration_ms,
                delay_ms: track.delay_ms,
                easing: track.easing.clone(),
            })
            .collect()
    }
}

/// Public view of one active transition track (mirrors the JS oracle
/// `inspect().tracks[]` entry fields plus the structured easing).
#[derive(Debug, Clone, PartialEq)]
pub struct TrackSnapshot {
    pub kind: TransKind,
    pub from: TransValue,
    pub to: TransValue,
    pub start_time_ms: f64,
    pub duration_ms: f64,
    pub delay_ms: f64,
    pub easing: EasingSpec,
}

/// Apply transition overrides on top of animation overrides (JS
/// `applyTransitionStyleOverrides(animatedStyle, overrides)`).
pub fn apply_transition_overrides(base: &mut AnimOverrides, overrides: &[(TransKind, TransValue)]) {
    for (kind, value) in overrides {
        match (kind, value) {
            (TransKind::Opacity, TransValue::Number(v)) => base.opacity = Some(*v),
            (TransKind::Transform, TransValue::Transform(m)) => base.transform = Some(*m),
            (TransKind::Color, TransValue::Color(c)) => base.color = Some(*c),
            (TransKind::BgColor, TransValue::Color(c)) => base.bg_color = Some(*c),
            (TransKind::BorderColor, TransValue::Color(c)) => base.border_color = Some(*c),
            (TransKind::BorderWidth, TransValue::Number(v)) => base.border_width = Some(*v),
            (TransKind::BorderStyle, TransValue::BorderStyle(c)) => base.border_style = Some(*c),
            (TransKind::Radius, TransValue::Radius(r)) => base.radius = Some(*r),
            (TransKind::Visibility, TransValue::Visibility(c)) => base.visibility = Some(*c),
            (TransKind::Shadow, TransValue::Shadow(layers)) => base.shadow = Some(layers.clone()),
            _ => {}
        }
    }
}

/// Identity matrix helper used by tests.
pub const TRANSITION_IDENTITY: [f64; 6] = IDENTITY_MATRIX;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::style_row::{StyleStatic, IDENTITY_MATRIX};
    use crate::anim::{EasingSpec, TransitionSpec};

    fn static_style(opacity: f64, color: [f64; 4]) -> StyleStatic {
        StyleStatic {
            opacity,
            transform: IDENTITY_MATRIX,
            transform_ref: None,
            transform_origin: [audit_ust1::Length::unset(); 3],
            transform_perspective: audit_ust1::Length::unset(),
            color,
            bg_color: [0.0, 0.0, 0.0, 0.0],
            border_color: [0.0, 0.0, 0.0, 1.0],
            border_widths: [0.0, 0.0, 0.0, 0.0],
            border_width: 0.0,
            border_style: 0,
            radius: [0.0, 0.0, 0.0, 0.0],
            visibility: 0,
            shadow_box: Vec::new(),
            shadow_text: Vec::new(),
            shadow_ref: None,
            animation_ref: None,
            font_size: 16.0,
        }
    }

    fn linear_transition(property: &str, duration: f64) -> TransitionSpec {
        TransitionSpec {
            property: property.to_string(),
            duration,
            delay: 0.0,
            easing: EasingSpec::Keyword(1),
        }
    }

    #[test]
    fn start_progress_and_settle() {
        let mut reg = TransitionRegistry::new();
        let records = vec![linear_transition("opacity", 1.0)];
        let key = (7, 0);
        // First visit adopts baseline.
        let r0 = reg.advance(key, &capture_computed(&static_style(1.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 0.0);
        assert!(r0.overrides.is_empty());
        // Second visit at t=0.1 with opacity change -> starts track at 0.1s.
        let r1 = reg.advance(key, &capture_computed(&static_style(0.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 100.0);
        assert_eq!(r1.started_count, 1);
        assert_eq!(r1.overrides, vec![(TransKind::Opacity, TransValue::Number(1.0))]);
        // Mid track at t=600ms -> 0.5 progress.
        let r2 = reg.advance(key, &capture_computed(&static_style(0.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 600.0);
        assert_eq!(r2.overrides, vec![(TransKind::Opacity, TransValue::Number(0.5))]);
        // End at t=1100ms -> settled, dropped, no overrides.
        let r3 = reg.advance(key, &capture_computed(&static_style(0.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 1100.0);
        assert_eq!(r3.settled_count, 1);
        assert!(r3.overrides.is_empty());
        assert_eq!(r3.track_count, 0);
    }

    #[test]
    fn retarget_and_prune() {
        let mut reg = TransitionRegistry::new();
        let records = vec![linear_transition("all", 1.0)];
        let key = (9, 1);
        reg.advance(key, &capture_computed(&static_style(1.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 0.0);
        reg.advance(key, &capture_computed(&static_style(0.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 100.0);
        // At 600ms value is 0.5; change target to 1.0 -> retarget from 0.5.
        let r = reg.advance(key, &capture_computed(&static_style(1.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 600.0);
        assert_eq!(r.retargeted_count, 1);
        assert_eq!(r.overrides, vec![(TransKind::Opacity, TransValue::Number(0.5))]);
        // Halfway through the new 1s track -> 0.75.
        let r2 = reg.advance(key, &capture_computed(&static_style(1.0, [0.0, 0.0, 0.0, 1.0])), Some(&records), 1100.0);
        match r2.overrides.as_slice() {
            [(TransKind::Opacity, TransValue::Number(v))] => assert!((v - 0.75).abs() < 1e-9),
            other => panic!("unexpected overrides {other:?}"),
        }
        // Prune by node id set.
        let mut seen = BTreeSet::new();
        seen.insert(10);
        reg.prune_by_node_ids(&seen);
        assert!(reg.is_empty());
    }

    #[test]
    fn no_transition_cancels_active_track() {
        let mut reg = TransitionRegistry::new();
        let key = (1, 0);
        reg.advance(key, &capture_computed(&static_style(1.0, [0.0, 0.0, 0.0, 1.0])), None, 0.0);
        reg.advance(key, &capture_computed(&static_style(0.0, [0.0, 0.0, 0.0, 1.0])), None, 100.0);
        assert!(reg.is_empty() || reg.entries.values().all(|e| e.tracks.is_empty()));
        let r = reg.advance(key, &capture_computed(&static_style(0.5, [0.0, 0.0, 0.0, 1.0])), None, 200.0);
        assert!(r.overrides.is_empty());
    }
}
