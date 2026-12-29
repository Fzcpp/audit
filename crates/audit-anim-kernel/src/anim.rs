//! Decode UST1 `animations` side-table rows into structured animation and
//! transition records (mirrors JS `v2AnimationStyleFromRow` in
//! `src/air-runtime/render-plan.mjs`).
//!
//! Entry kinds: 1 animation, 2 transition (M199 / style-side-tables-core
//! `SIDE_V2_ANIMATION_ENTRY_KIND`). Easing kinds: 1 keyword, 2 cubic-bezier,
//! 3 steps (0 unset and 4 linearStops are rejected fail-closed: the JS row
//! decoder returns null for them). Direction/fill/play-state codes are the
//! `SIDE_V2_ANIMATION_DIRECTION` / `SIDE_V2_FILL_MODE` / `SIDE_V2_PLAY_STATE`
//! tables; iteration kinds are `SIDE_V2_ITERATION_KIND`.

use audit_ust1::{AnimationEntry, AnimationsRow, Ust1Document};

use crate::easing::{evaluate_easing, Easing, StepPosition};

pub const ANIM_ENTRY_KIND_ANIMATION: u32 = 1;
pub const ANIM_ENTRY_KIND_TRANSITION: u32 = 2;

pub const EASING_KIND_KEYWORD: u32 = 1;
pub const EASING_KIND_CUBIC_BEZIER: u32 = 2;
pub const EASING_KIND_STEPS: u32 = 3;

pub const ANIM_DIRECTION_NORMAL: u32 = 1;
pub const ANIM_DIRECTION_REVERSE: u32 = 2;
pub const ANIM_DIRECTION_ALTERNATE: u32 = 3;
pub const ANIM_DIRECTION_ALTERNATE_REVERSE: u32 = 4;

pub const FILL_MODE_NONE: u32 = 1;
pub const FILL_MODE_FORWARDS: u32 = 2;
pub const FILL_MODE_BACKWARDS: u32 = 3;
pub const FILL_MODE_BOTH: u32 = 4;

pub const PLAY_STATE_RUNNING: u32 = 1;
pub const PLAY_STATE_PAUSED: u32 = 2;

pub const ITERATION_KIND_FINITE: u32 = 1;
pub const ITERATION_KIND_INFINITE: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnimError {
    pub code: &'static str,
}

impl AnimError {
    fn new(code: &'static str) -> Self {
        Self { code }
    }
}

impl core::fmt::Display for AnimError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "animation row decode error: {}", self.code)
    }
}

impl std::error::Error for AnimError {}

#[derive(Debug, Clone, PartialEq)]
pub enum EasingSpec {
    Keyword(u32),
    CubicBezier { x1: f64, y1: f64, x2: f64, y2: f64 },
    Steps { count: u32, position: u32 },
}

impl EasingSpec {
    pub fn from_entry(entry: &AnimationEntry) -> Result<EasingSpec, AnimError> {
        match entry.easing_kind {
            EASING_KIND_KEYWORD => {
                if !(1..=7).contains(&entry.easing_keyword) {
                    return Err(AnimError::new("InvalidEasingKeyword"));
                }
                Ok(EasingSpec::Keyword(entry.easing_keyword))
            }
            EASING_KIND_CUBIC_BEZIER => {
                if entry.easing_keyword != 0 {
                    return Err(AnimError::new("InvalidEasing"));
                }
                let x1 = entry.bezier_x1 as f64;
                let y1 = entry.bezier_y1 as f64;
                let x2 = entry.bezier_x2 as f64;
                let y2 = entry.bezier_y2 as f64;
                if ![x1, y1, x2, y2].iter().all(|v| v.is_finite()) {
                    return Err(AnimError::new("InvalidEasing"));
                }
                if !(0.0..=1.0).contains(&x1) || !(0.0..=1.0).contains(&x2) {
                    return Err(AnimError::new("InvalidEasing"));
                }
                Ok(EasingSpec::CubicBezier { x1, y1, x2, y2 })
            }
            EASING_KIND_STEPS => {
                if entry.easing_keyword != 0 {
                    return Err(AnimError::new("InvalidEasing"));
                }
                let count = entry.steps_count;
                if count < 1 || !(1..=6).contains(&entry.steps_position) {
                    return Err(AnimError::new("InvalidEasing"));
                }
                // steps position code 3 == jump-none requires count >= 2.
                if entry.steps_position == 3 && count < 2 {
                    return Err(AnimError::new("InvalidEasing"));
                }
                Ok(EasingSpec::Steps { count, position: entry.steps_position })
            }
            _ => Err(AnimError::new("UnsupportedEasingKind")),
        }
    }

    pub fn to_easing(&self) -> Easing {
        match *self {
            EasingSpec::Keyword(code) => match code {
                1 => Easing::Linear,
                2 => Easing::CubicBezier { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1.0 },
                3 => Easing::CubicBezier { x1: 0.42, y1: 0.0, x2: 1.0, y2: 1.0 },
                4 => Easing::CubicBezier { x1: 0.0, y1: 0.0, x2: 0.58, y2: 1.0 },
                5 => Easing::CubicBezier { x1: 0.42, y1: 0.0, x2: 0.58, y2: 1.0 },
                6 => Easing::Steps { count: 1, position: StepPosition::Start },
                7 => Easing::Steps { count: 1, position: StepPosition::End },
                _ => Easing::Linear,
            },
            EasingSpec::CubicBezier { x1, y1, x2, y2 } => Easing::CubicBezier { x1, y1, x2, y2 },
            EasingSpec::Steps { count, position } => Easing::Steps {
                count,
                position: match position {
                    1 => StepPosition::JumpStart,
                    2 => StepPosition::JumpEnd,
                    3 => StepPosition::JumpNone,
                    4 => StepPosition::JumpBoth,
                    5 => StepPosition::Start,
                    _ => StepPosition::End,
                },
            },
        }
    }

    /// Evaluate like JS `evaluateTimingFunction(timingString, progress)`
    /// where the structured row was converted to a CSS token string: a
    /// non-finite result yields `None`.
    pub fn evaluate(&self, progress: f64) -> Option<f64> {
        if !progress.is_finite() {
            return None;
        }
        let out = evaluate_easing(&self.to_easing(), progress);
        if out.is_finite() {
            Some(out)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum IterationCount {
    Finite(f64),
    Infinite,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnimationSpec {
    /// `None` = animation-name `none` (keyframesRef string id 0).
    pub name: Option<String>,
    pub duration: f64,
    pub delay: f64,
    pub easing: EasingSpec,
    pub iteration_count: IterationCount,
    pub direction: u32,
    pub fill_mode: u32,
    pub play_state: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransitionSpec {
    pub property: String,
    pub duration: f64,
    pub delay: f64,
    pub easing: EasingSpec,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct AnimationStyle {
    pub animations: Vec<AnimationSpec>,
    pub transitions: Vec<TransitionSpec>,
}

/// Decode one UST1 `animations` row. Every entry must be semantically valid;
/// a single invalid entry fails the whole row (JS `v2AnimationStyleFromRow`
/// returns null, but our input boundary fails closed at set_side_tables).
pub fn decode_animation_style(
    doc: &Ust1Document,
    row: &AnimationsRow,
) -> Result<AnimationStyle, AnimError> {
    let mut style = AnimationStyle::default();
    for entry in &row.entries {
        let easing = EasingSpec::from_entry(entry)?;
        let duration = entry.duration as f64;
        let delay = entry.delay as f64;
        if !duration.is_finite() || duration < 0.0 {
            return Err(AnimError::new("InvalidDuration"));
        }
        if !delay.is_finite() {
            return Err(AnimError::new("InvalidDelay"));
        }
        match entry.entry_kind {
            ANIM_ENTRY_KIND_ANIMATION => {
                if entry.property_id != 0 {
                    return Err(AnimError::new("AnimationPropertyMustBeZero"));
                }
                let name = if entry.keyframes_ref == 0 {
                    None
                } else {
                    match doc.string_id(entry.keyframes_ref) {
                        Some(s) => Some(s.to_string()),
                        None => return Err(AnimError::new("InvalidKeyframesRef")),
                    }
                };
                if !(1..=4).contains(&entry.direction) {
                    return Err(AnimError::new("InvalidDirection"));
                }
                if !(1..=4).contains(&entry.fill_mode) {
                    return Err(AnimError::new("InvalidFillMode"));
                }
                if !(1..=2).contains(&entry.play_state) {
                    return Err(AnimError::new("InvalidPlayState"));
                }
                let iteration_count = match entry.iteration_kind {
                    ITERATION_KIND_FINITE => {
                        let n = entry.iteration_count as f64;
                        if !n.is_finite() || !(n > 0.0) {
                            return Err(AnimError::new("InvalidIterationCount"));
                        }
                        IterationCount::Finite(n)
                    }
                    ITERATION_KIND_INFINITE => IterationCount::Infinite,
                    _ => return Err(AnimError::new("InvalidIterationKind")),
                };
                style.animations.push(AnimationSpec {
                    name,
                    duration,
                    delay,
                    easing,
                    iteration_count,
                    direction: entry.direction,
                    fill_mode: entry.fill_mode,
                    play_state: entry.play_state,
                });
            }
            ANIM_ENTRY_KIND_TRANSITION => {
                if entry.keyframes_ref != 0 {
                    return Err(AnimError::new("TransitionKeyframesMustBeZero"));
                }
                if entry.property_id == 0 {
                    return Err(AnimError::new("TransitionPropertyMissing"));
                }
                let property = match doc.string_id(entry.property_id) {
                    Some(s) => s.to_string(),
                    None => return Err(AnimError::new("InvalidPropertyRef")),
                };
                if entry.iteration_kind != 0 || entry.iteration_count != 0.0 {
                    return Err(AnimError::new("TransitionIterationMustBeZero"));
                }
                style.transitions.push(TransitionSpec { property, duration, delay, easing });
            }
            _ => return Err(AnimError::new("InvalidEntryKind")),
        }
    }
    Ok(style)
}

/// Validate + decode every `animations` row of a UST1 document, returning the
/// decoded styles indexed by (1-based row id - 1).
pub fn decode_all_animation_rows(doc: &Ust1Document) -> Result<Vec<AnimationStyle>, AnimError> {
    let mut out = Vec::with_capacity(doc.tables.animations.len());
    for row in &doc.tables.animations {
        out.push(decode_animation_style(doc, row)?);
    }
    Ok(out)
}
