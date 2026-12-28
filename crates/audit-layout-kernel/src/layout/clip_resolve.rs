// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! M1449：CSS Shapes 1 `clip-path` 符号形状按参考盒（border box）解析。
//!
//! 本模块是纯 Rust、无外部依赖、零 CSS 字符串解析的几何求解器：
//! - 输入 [`SymbolicClipShape`] 用纯数值 token 描述形状（`px`/`%` 已是数值，
//!   `calc()`/`em`/`rem`/`vw`/`vh` 等由上游样式解析器求值为数值后再进本模块）；
//! - 传入的 `border_box` 即 CSS `clip-path` 的参考盒（AIR 默认 border-box；
//!   padding-box/content-box 由调用方先换算出参考矩形再传入）；
//! - 输出 [`ResolvedClipShape`] 为绝对布局坐标（含盒原点偏移）的已解析几何。
//!
//! 解析规则（CSS Shapes 1 + CSS Backgrounds & Borders）：
//! - `inset()`：top/bottom 对参考盒高、left/right 对参考盒宽；负偏移合法并向外扩张
//!   形状（不钳制）；`round` 半径 rx 对参考盒宽、ry 对参考盒高解析百分比（单组半径
//!   时同一 token 分别对宽高解析），随后按 border-radius 全局重叠规则
//!   `f = min(1, w/(rTLx+rTRx), w/(rBLx+rBRx), h/(rTLy+rBLy), h/(rTRy+rBRy))`
//!   对全部八个半径统一缩放（绝不做逐角独立钳制）；负半径按 0 处理。
//! - `circle()`/`ellipse()`：中心由 `<position>` 决定（默认 50% 50%）；圆半径百分比
//!   对 `sqrt(w²+h²)/sqrt(2)` 解析；椭圆 rx/ry 分别对宽/高解析；`closest-side` /
//!   `farthest-side` 按中心到参考盒四边距离计算（圆取全轴极值，椭圆按轴分别取）；
//!   角关键词按中心到参考盒四角欧氏距离选角（圆取距离本身，椭圆各轴取分量 ×√2）；
//!   计算为负的半径（例如中心在盒外时的 `closest-side`）钳到 0（空形状）。
//! - `polygon()`：`px`/`%` 对参考盒 x/y/w/h 映射，点表**无点数上限**（蓝图 §4.4
//!   要求上游 4096 点域全域合法，不截断、不 fail-open）；fill rule 保留。
//! - `rect()` / `xywh()`：按 CSS Shapes 1 语义解析为统一的 `Inset` 输出（`rect()`
//!   的 right/bottom 为距参考盒左/上边缘的距离，right < left 时宽度钳到 0；`xywh()`
//!   的 w/h 为负时 fail-closed 返回 `None`）。
//!
//! 失败关闭：任何非有限输入（NaN/±Inf）、退化参考盒（w<=0 或 h<=0，匹配 AIR
//! `normalizeBox` 口径）、不足 3 点的 polygon、以及解析结果溢出 f32 的情况都返回
//! `None`，绝不 panic、绝不产出 NaN/Inf 几何。`SymbolicClipShape::None` 表示无裁剪，
//! 与参考盒无关地返回 `Some(ResolvedClipShape::None)`。
//!
//! [`ResolvedClipShape::contains_point`] 是解析精确判定（圆/椭圆/圆角矩形用精确
//! 二次曲线不等式，多边形按半开边规则的奇偶/非零环绕数，边界点按 AIR 契约算在内）；
//! [`ResolvedClipShape::to_polyline`] 仅用于后续 stencil/纹理三角化，不参与判定。
#![allow(dead_code)]

use std::f64::consts::{FRAC_PI_2, PI, SQRT_2};

/// 已解析形状的参考盒 / 几何矩形（绝对布局坐标，f32）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self { Self { x, y, w, h } }
}

/// 绝对布局坐标点。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f32,
    pub y: f32,
}

impl Point {
    pub fn new(x: f32, y: f32) -> Self { Self { x, y } }
}

/// 符号长度：只有已求值的 px 数值与百分比数值两种形式（零 CSS 字符串解析）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ShapeLength {
    Px(f32),
    Percent(f32),
}

/// polygon() 填充规则。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FillRule {
    NonZero,
    EvenOdd,
}

impl Default for FillRule {
    fn default() -> Self { FillRule::NonZero }
}

/// circle()/ellipse() 半径：显式长度或 CSS Shapes 半径关键词。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ShapeRadius {
    Length(ShapeLength),
    ClosestSide,
    FarthestSide,
    ClosestCorner,
    FarthestCorner,
}

/// polygon() 单个顶点（x 对参考盒宽、y 对参考盒高）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapePoint {
    pub x: ShapeLength,
    pub y: ShapeLength,
}

impl ShapePoint {
    pub fn new(x: ShapeLength, y: ShapeLength) -> Self { Self { x, y } }
}

/// CSS `<position>` 关键词（left/center/right 属横轴，top/center/bottom 属纵轴）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PositionKeyword {
    Left,
    Center,
    Right,
    Top,
    Bottom,
}

/// `<position>` 的单个轴分量（CSS Values 4 / CSS Shapes 1 `<position>` 语法）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PositionComponent {
    /// 纯关键词：left/right（x 轴）、top/bottom（y 轴）或 center（两轴均可）。
    Keyword(PositionKeyword),
    /// 长度或百分比（对所在轴基准解析）。
    LengthPct(ShapeLength),
    /// 3/4 值语法中的「边关键词 + 偏移」：`right 10px` = 右边向内 10px，
    /// `left 20%` = 左边向内 20%，`bottom 10px` = 底边向内 10px。
    EdgeOffset { keyword: PositionKeyword, offset: ShapeLength },
}

/// circle()/ellipse() 的 `at <position>`，按轴拆好的 x/y 分量。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapePosition {
    pub x: PositionComponent,
    pub y: PositionComponent,
}

impl Default for ShapePosition {
    fn default() -> Self { Self::center() }
}

impl ShapePosition {
    /// 默认位置：`50% 50%`（`at center center`）。
    pub fn center() -> Self {
        Self {
            x: PositionComponent::Keyword(PositionKeyword::Center),
            y: PositionComponent::Keyword(PositionKeyword::Center),
        }
    }

    /// 按 CSS Values 4 `<position>` 的 1/2/3/4 值语法把组件序列归一到 x/y 轴。
    /// 支持：
    /// - 1 值：`top`/`bottom` 归纵轴，其余归横轴，另一轴补 `center`；
    /// - 2 值：`left`/`right` 与 `top`/`bottom` 关键词对可互换顺序；否则第一值横轴、
    ///   第二值纵轴（与 CSS `<position>` 兼容性规则一致）；
    /// - 3 值：一组「边关键词 + 长度百分比」与另一轴单值；
    /// - 4 值：两组「边关键词 + 长度百分比」，横纵轴各一组（顺序任意）。
    /// 语法非法返回 `None`。
    pub fn from_components(components: &[PositionComponent]) -> Option<Self> {
        match components.len() {
            1 => {
                let component = components[0];
                match pure_axis(component) {
                    Some(Axis::Y) => Some(Self { x: center_component(), y: component }),
                    _ if valid_for_x(component) => Some(Self { x: component, y: center_component() }),
                    _ => None,
                }
            }
            2 => {
                let a = components[0];
                let b = components[1];
                let a_axis = pure_axis(a);
                let b_axis = pure_axis(b);
                if a_axis == Some(Axis::X) && b_axis == Some(Axis::Y) {
                    return Some(Self { x: a, y: b });
                }
                if a_axis == Some(Axis::Y) && b_axis == Some(Axis::X) {
                    return Some(Self { x: b, y: a });
                }
                if valid_for_x(a) && valid_for_y(b) {
                    return Some(Self { x: a, y: b });
                }
                if matches!(a, PositionComponent::Keyword(_))
                    && matches!(b, PositionComponent::Keyword(_))
                    && valid_for_x(b)
                    && valid_for_y(a)
                {
                    return Some(Self { x: b, y: a });
                }
                None
            }
            3 => {
                if let Some((axis, edge)) = edge_pair(components[0], components[1]) {
                    let single = components[2];
                    return match axis {
                        Axis::X => valid_for_y(single).then_some(Self { x: edge, y: single }),
                        Axis::Y => valid_for_x(single).then_some(Self { x: single, y: edge }),
                    };
                }
                if let Some((axis, edge)) = edge_pair(components[1], components[2]) {
                    let single = components[0];
                    return match axis {
                        Axis::X => valid_for_y(single).then_some(Self { x: edge, y: single }),
                        Axis::Y => valid_for_x(single).then_some(Self { x: single, y: edge }),
                    };
                }
                None
            }
            4 => {
                let (first_axis, first) = edge_pair(components[0], components[1])?;
                let (second_axis, second) = edge_pair(components[2], components[3])?;
                match (first_axis, second_axis) {
                    (Axis::X, Axis::Y) => Some(Self { x: first, y: second }),
                    (Axis::Y, Axis::X) => Some(Self { x: second, y: first }),
                    _ => None,
                }
            }
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Axis {
    X,
    Y,
}

fn center_component() -> PositionComponent {
    PositionComponent::Keyword(PositionKeyword::Center)
}

fn edge_keyword_axis(keyword: PositionKeyword) -> Option<Axis> {
    match keyword {
        PositionKeyword::Left | PositionKeyword::Right => Some(Axis::X),
        PositionKeyword::Top | PositionKeyword::Bottom => Some(Axis::Y),
        PositionKeyword::Center => None,
    }
}

fn pure_axis(component: PositionComponent) -> Option<Axis> {
    match component {
        PositionComponent::Keyword(keyword) => edge_keyword_axis(keyword),
        PositionComponent::EdgeOffset { keyword, .. } => edge_keyword_axis(keyword),
        PositionComponent::LengthPct(_) => None,
    }
}

fn valid_for_x(component: PositionComponent) -> bool {
    matches!(pure_axis(component), None | Some(Axis::X))
}

fn valid_for_y(component: PositionComponent) -> bool {
    matches!(pure_axis(component), None | Some(Axis::Y))
}

fn edge_pair(keyword: PositionComponent, offset: PositionComponent) -> Option<(Axis, PositionComponent)> {
    match (keyword, offset) {
        (PositionComponent::Keyword(keyword), PositionComponent::LengthPct(offset)) => {
            let axis = edge_keyword_axis(keyword)?;
            Some((axis, PositionComponent::EdgeOffset { keyword, offset }))
        }
        _ => None,
    }
}

/// 四角半径长度表，CSS 角序：top-left、top-right、bottom-right、bottom-left。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapeRadii4 {
    pub top_left: ShapeLength,
    pub top_right: ShapeLength,
    pub bottom_right: ShapeLength,
    pub bottom_left: ShapeLength,
}

impl ShapeRadii4 {
    pub fn new(top_left: ShapeLength, top_right: ShapeLength, bottom_right: ShapeLength, bottom_left: ShapeLength) -> Self {
        Self { top_left, top_right, bottom_right, bottom_left }
    }

    /// CSS 单值 radius 简写：四角同值。
    pub fn all(length: ShapeLength) -> Self {
        Self { top_left: length, top_right: length, bottom_right: length, bottom_left: length }
    }
}

/// `inset()` / `rect()` / `xywh()` 的 `round <border-radius>` 半径表。
/// `vertical: None` 表示未写 `/ vertical`：同一 token 列表分别对宽（rx）与高（ry）
/// 解析百分比（CSS border-radius 单组半径语义）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BorderRadii {
    pub horizontal: ShapeRadii4,
    pub vertical: Option<ShapeRadii4>,
}

/// 已解析并经全局角重叠缩放的圆角半径（绝对 px，CSS 角序 TL/TR/BR/BL）。
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct ResolvedRadii {
    pub horizontal: [f32; 4],
    pub vertical: [f32; 4],
}

/// 符号 clip 形状（`clipShapes[]` side-table 行语义，纯数值 token）。
#[derive(Clone, Debug, PartialEq)]
pub enum SymbolicClipShape {
    /// `clip-path: none`：无裁剪。
    None,
    Inset {
        top: ShapeLength,
        right: ShapeLength,
        bottom: ShapeLength,
        left: ShapeLength,
        round: Option<BorderRadii>,
    },
    Circle {
        radius: ShapeRadius,
        position: ShapePosition,
    },
    Ellipse {
        rx: ShapeRadius,
        ry: ShapeRadius,
        position: ShapePosition,
    },
    Polygon {
        fill_rule: FillRule,
        points: Vec<ShapePoint>,
    },
    /// CSS Shapes 1 `rect(top right bottom left round ...)`：top/left 为距上/左边缘的
    /// 距离，right/bottom 为距左/上边缘的坐标距离（与 `clip-path.mjs` 解析口径一致）。
    Rect {
        top: ShapeLength,
        right: ShapeLength,
        bottom: ShapeLength,
        left: ShapeLength,
        round: Option<BorderRadii>,
    },
    /// CSS Shapes 1 `xywh(x y w h round ...)`：w/h 必须非负（解析后为负则 fail-closed）。
    Xywh {
        x: ShapeLength,
        y: ShapeLength,
        w: ShapeLength,
        h: ShapeLength,
        round: Option<BorderRadii>,
    },
}

/// 已解析 clip 形状（绝对布局 px）。`rect()`/`xywh()` 统一归入 `Inset` 输出。
#[derive(Clone, Debug, PartialEq)]
pub enum ResolvedClipShape {
    None,
    Inset {
        rect: Rect,
        round: Option<ResolvedRadii>,
    },
    Circle {
        center_x: f32,
        center_y: f32,
        radius: f32,
    },
    Ellipse {
        center_x: f32,
        center_y: f32,
        rx: f32,
        ry: f32,
    },
    Polygon {
        fill_rule: FillRule,
        points: Vec<Point>,
    },
}

fn finite_f64(value: f32) -> Option<f64> {
    if value.is_finite() { Some(value as f64) } else { None }
}

fn to_f32(value: f64) -> Option<f32> {
    if !value.is_finite() { return None; }
    let out = value as f32;
    out.is_finite().then_some(out)
}

fn length_value(length: ShapeLength, axis_base: f64) -> Option<f64> {
    match length {
        ShapeLength::Px(value) => finite_f64(value),
        ShapeLength::Percent(percent) => {
            let percent = finite_f64(percent)?;
            let value = axis_base * percent / 100.0;
            value.is_finite().then_some(value)
        }
    }
}

fn valid_box(border_box: Rect) -> Option<(f64, f64, f64, f64)> {
    let x = finite_f64(border_box.x)?;
    let y = finite_f64(border_box.y)?;
    let w = finite_f64(border_box.w)?;
    let h = finite_f64(border_box.h)?;
    if !(w > 0.0) || !(h > 0.0) { return None; }
    Some((x, y, w, h))
}

fn finite_non_negative(value: f32) -> f64 {
    if value.is_finite() && value > 0.0 { value as f64 } else { 0.0 }
}

fn global_radius_scale_f64(width: f32, height: f32, horizontal: [f32; 4], vertical: [f32; 4]) -> f64 {
    let w = finite_non_negative(width);
    let h = finite_non_negative(height);
    let hx = [
        finite_non_negative(horizontal[0]),
        finite_non_negative(horizontal[1]),
        finite_non_negative(horizontal[2]),
        finite_non_negative(horizontal[3]),
    ];
    let vy = [
        finite_non_negative(vertical[0]),
        finite_non_negative(vertical[1]),
        finite_non_negative(vertical[2]),
        finite_non_negative(vertical[3]),
    ];
    let checks = [
        (hx[0] + hx[1], w),
        (hx[3] + hx[2], w),
        (vy[0] + vy[3], h),
        (vy[1] + vy[2], h),
    ];
    let mut factor = 1.0f64;
    for (sum, edge) in checks {
        if sum > 0.0 {
            let ratio = edge / sum;
            if ratio < factor { factor = ratio; }
        }
    }
    factor.clamp(0.0, 1.0)
}

/// 计算 CSS Backgrounds & Borders 的全局角重叠缩放系数：
/// `f = min(1, w/(rTLx+rTRx), w/(rBLx+rBRx), h/(rTLy+rBLy), h/(rTRy+rBRy))`。
/// 角序为 TL/TR/BR/BL；分母 <= 0 的项忽略；非有限或负数输入按 0 处理，
/// 返回值恒为有限值且落在 [0, 1]。
pub fn global_radius_scale(width: f32, height: f32, horizontal: [f32; 4], vertical: [f32; 4]) -> f32 {
    global_radius_scale_f64(width, height, horizontal, vertical) as f32
}

/// 对八个圆角半径（水平 + 垂直，CSS 角序 TL/TR/BR/BL）统一应用全局重叠缩放。
/// 先净化非有限/负值输入为 0，再把全部角乘以同一系数（**绝不**逐角独立钳制），
/// 返回所用缩放系数 `f ∈ [0, 1]`。
pub fn apply_global_radius_scale(
    width: f32,
    height: f32,
    horizontal: &mut [f32; 4],
    vertical: &mut [f32; 4],
) -> f32 {
    for value in horizontal.iter_mut() {
        *value = finite_non_negative(*value) as f32;
    }
    for value in vertical.iter_mut() {
        *value = finite_non_negative(*value) as f32;
    }
    let factor = global_radius_scale_f64(width, height, *horizontal, *vertical);
    for value in horizontal.iter_mut() {
        *value = (*value as f64 * factor) as f32;
    }
    for value in vertical.iter_mut() {
        *value = (*value as f64 * factor) as f32;
    }
    factor as f32
}

/// 把符号 clip 形状按参考盒（border box）解析为绝对布局 px 几何。
///
/// 返回 `None` 的失败关闭条件：除 `None` 形状外的任何形状遇到非有限参考盒、
/// 非正宽高参考盒（`w <= 0` 或 `h <= 0`）、非有限长度/位置/半径输入、不足 3 点的
/// polygon、负尺寸 `xywh`、或解析结果超出 f32 可表示范围。
pub fn resolve_clip_shape_for_box(shape: &SymbolicClipShape, border_box: Rect) -> Option<ResolvedClipShape> {
    if matches!(shape, SymbolicClipShape::None) {
        return Some(ResolvedClipShape::None);
    }
    let (bx, by, bw, bh) = valid_box(border_box)?;
    match shape {
        SymbolicClipShape::None => Some(ResolvedClipShape::None),
        SymbolicClipShape::Inset { top, right, bottom, left, round } => {
            resolve_inset(*top, *right, *bottom, *left, *round, bx, by, bw, bh)
        }
        SymbolicClipShape::Rect { top, right, bottom, left, round } => {
            resolve_rect(*top, *right, *bottom, *left, *round, bx, by, bw, bh)
        }
        SymbolicClipShape::Xywh { x, y, w, h, round } => {
            resolve_xywh(*x, *y, *w, *h, *round, bx, by, bw, bh)
        }
        SymbolicClipShape::Circle { radius, position } => resolve_circle(*radius, *position, bx, by, bw, bh),
        SymbolicClipShape::Ellipse { rx, ry, position } => resolve_ellipse(*rx, *ry, *position, bx, by, bw, bh),
        SymbolicClipShape::Polygon { fill_rule, points } => resolve_polygon(*fill_rule, points, bx, by, bw, bh),
    }
}

fn resolve_inset(
    top: ShapeLength,
    right: ShapeLength,
    bottom: ShapeLength,
    left: ShapeLength,
    round: Option<BorderRadii>,
    bx: f64,
    by: f64,
    bw: f64,
    bh: f64,
) -> Option<ResolvedClipShape> {
    let top_px = length_value(top, bh)?;
    let right_px = length_value(right, bw)?;
    let bottom_px = length_value(bottom, bh)?;
    let left_px = length_value(left, bw)?;
    let rect = Rect {
        x: to_f32(bx + left_px)?,
        y: to_f32(by + top_px)?,
        w: to_f32(bw - left_px - right_px)?,
        h: to_f32(bh - top_px - bottom_px)?,
    };
    let resolved_round = match round {
        None => None,
        Some(radii) => Some(resolve_border_radii(radii, bw, bh, rect.w.max(0.0), rect.h.max(0.0))?),
    };
    Some(ResolvedClipShape::Inset { rect, round: resolved_round })
}

fn resolve_rect(
    top: ShapeLength,
    right: ShapeLength,
    bottom: ShapeLength,
    left: ShapeLength,
    round: Option<BorderRadii>,
    bx: f64,
    by: f64,
    bw: f64,
    bh: f64,
) -> Option<ResolvedClipShape> {
    let top_px = length_value(top, bh)?;
    let right_px = length_value(right, bw)?;
    let bottom_px = length_value(bottom, bh)?;
    let left_px = length_value(left, bw)?;
    let rect = Rect {
        x: to_f32(bx + left_px)?,
        y: to_f32(by + top_px)?,
        w: to_f32((right_px - left_px).max(0.0))?,
        h: to_f32((bottom_px - top_px).max(0.0))?,
    };
    let resolved_round = match round {
        None => None,
        Some(radii) => Some(resolve_border_radii(radii, bw, bh, rect.w.max(0.0), rect.h.max(0.0))?),
    };
    Some(ResolvedClipShape::Inset { rect, round: resolved_round })
}

fn resolve_xywh(
    x: ShapeLength,
    y: ShapeLength,
    w: ShapeLength,
    h: ShapeLength,
    round: Option<BorderRadii>,
    bx: f64,
    by: f64,
    bw: f64,
    bh: f64,
) -> Option<ResolvedClipShape> {
    let x_px = length_value(x, bw)?;
    let y_px = length_value(y, bh)?;
    let w_px = length_value(w, bw)?;
    let h_px = length_value(h, bh)?;
    if w_px < 0.0 || h_px < 0.0 { return None; }
    let rect = Rect {
        x: to_f32(bx + x_px)?,
        y: to_f32(by + y_px)?,
        w: to_f32(w_px)?,
        h: to_f32(h_px)?,
    };
    let resolved_round = match round {
        None => None,
        Some(radii) => Some(resolve_border_radii(radii, bw, bh, rect.w.max(0.0), rect.h.max(0.0))?),
    };
    Some(ResolvedClipShape::Inset { rect, round: resolved_round })
}

fn resolve_radii_list(list: ShapeRadii4, base: f64) -> Option<[f64; 4]> {
    let tl = length_value(list.top_left, base)?.max(0.0);
    let tr = length_value(list.top_right, base)?.max(0.0);
    let br = length_value(list.bottom_right, base)?.max(0.0);
    let bl = length_value(list.bottom_left, base)?.max(0.0);
    Some([tl, tr, br, bl])
}

fn resolve_border_radii(radii: BorderRadii, ref_w: f64, ref_h: f64, inner_w: f32, inner_h: f32) -> Option<ResolvedRadii> {
    let hx = resolve_radii_list(radii.horizontal, ref_w)?;
    let hy = match radii.vertical {
        Some(vertical) => resolve_radii_list(vertical, ref_h)?,
        None => resolve_radii_list(radii.horizontal, ref_h)?,
    };
    let mut horizontal = [to_f32(hx[0])?, to_f32(hx[1])?, to_f32(hx[2])?, to_f32(hx[3])?];
    let mut vertical = [to_f32(hy[0])?, to_f32(hy[1])?, to_f32(hy[2])?, to_f32(hy[3])?];
    apply_global_radius_scale(inner_w, inner_h, &mut horizontal, &mut vertical);
    Some(ResolvedRadii { horizontal, vertical })
}

fn resolve_position(position: ShapePosition, bx: f64, by: f64, bw: f64, bh: f64) -> Option<(f64, f64)> {
    let x = resolve_position_component(position.x, Axis::X, bw)?;
    let y = resolve_position_component(position.y, Axis::Y, bh)?;
    let cx = bx + x;
    let cy = by + y;
    (cx.is_finite() && cy.is_finite()).then_some((cx, cy))
}

fn resolve_position_component(component: PositionComponent, axis: Axis, base: f64) -> Option<f64> {
    match component {
        PositionComponent::Keyword(keyword) => match (axis, keyword) {
            (Axis::X, PositionKeyword::Left) => Some(0.0),
            (Axis::X, PositionKeyword::Center) => Some(base / 2.0),
            (Axis::X, PositionKeyword::Right) => Some(base),
            (Axis::Y, PositionKeyword::Top) => Some(0.0),
            (Axis::Y, PositionKeyword::Center) => Some(base / 2.0),
            (Axis::Y, PositionKeyword::Bottom) => Some(base),
            _ => None,
        },
        PositionComponent::LengthPct(length) => length_value(length, base),
        PositionComponent::EdgeOffset { keyword, offset } => {
            let offset_px = length_value(offset, base)?;
            match (axis, keyword) {
                (Axis::X, PositionKeyword::Left) => Some(offset_px),
                (Axis::X, PositionKeyword::Right) => Some(base - offset_px),
                (Axis::Y, PositionKeyword::Top) => Some(offset_px),
                (Axis::Y, PositionKeyword::Bottom) => Some(base - offset_px),
                _ => None,
            }
        }
    }
}

fn resolve_circle(radius: ShapeRadius, position: ShapePosition, bx: f64, by: f64, bw: f64, bh: f64) -> Option<ResolvedClipShape> {
    let (cx, cy) = resolve_position(position, bx, by, bw, bh)?;
    let radius_px = match radius {
        ShapeRadius::Length(length) => {
            let base = match length {
                ShapeLength::Percent(_) => bw.hypot(bh) / SQRT_2,
                ShapeLength::Px(_) => bw,
            };
            length_value(length, base)?
        }
        ShapeRadius::ClosestSide => circle_side_distance(cx, cy, bx, by, bw, bh, true),
        ShapeRadius::FarthestSide => circle_side_distance(cx, cy, bx, by, bw, bh, false),
        ShapeRadius::ClosestCorner => circle_corner_distance(cx, cy, bx, by, bw, bh, true),
        ShapeRadius::FarthestCorner => circle_corner_distance(cx, cy, bx, by, bw, bh, false),
    };
    let radius_px = radius_px.max(0.0);
    Some(ResolvedClipShape::Circle {
        center_x: to_f32(cx)?,
        center_y: to_f32(cy)?,
        radius: to_f32(radius_px)?,
    })
}

fn circle_side_distance(cx: f64, cy: f64, bx: f64, by: f64, bw: f64, bh: f64, closest: bool) -> f64 {
    let distances = [cx - bx, bx + bw - cx, cy - by, by + bh - cy];
    let mut picked = distances[0];
    for &distance in distances.iter().skip(1) {
        if (closest && distance < picked) || (!closest && distance > picked) {
            picked = distance;
        }
    }
    picked
}

fn pick_corner(cx: f64, cy: f64, bx: f64, by: f64, bw: f64, bh: f64, closest: bool) -> (f64, f64) {
    let corners = [(bx, by), (bx + bw, by), (bx, by + bh), (bx + bw, by + bh)];
    let mut chosen = corners[0];
    let mut best = (cx - chosen.0).hypot(cy - chosen.1);
    for &corner in corners.iter().skip(1) {
        let distance = (cx - corner.0).hypot(cy - corner.1);
        if (closest && distance < best) || (!closest && distance > best) {
            best = distance;
            chosen = corner;
        }
    }
    chosen
}

fn circle_corner_distance(cx: f64, cy: f64, bx: f64, by: f64, bw: f64, bh: f64, closest: bool) -> f64 {
    let chosen = pick_corner(cx, cy, bx, by, bw, bh, closest);
    (cx - chosen.0).hypot(cy - chosen.1)
}

fn resolve_ellipse(rx: ShapeRadius, ry: ShapeRadius, position: ShapePosition, bx: f64, by: f64, bw: f64, bh: f64) -> Option<ResolvedClipShape> {
    let (cx, cy) = resolve_position(position, bx, by, bw, bh)?;
    let rx_px = ellipse_radius_value(rx, true, cx, cy, bx, by, bw, bh)?.max(0.0);
    let ry_px = ellipse_radius_value(ry, false, cx, cy, bx, by, bw, bh)?.max(0.0);
    Some(ResolvedClipShape::Ellipse {
        center_x: to_f32(cx)?,
        center_y: to_f32(cy)?,
        rx: to_f32(rx_px)?,
        ry: to_f32(ry_px)?,
    })
}

fn ellipse_radius_value(
    radius: ShapeRadius,
    is_x: bool,
    cx: f64,
    cy: f64,
    bx: f64,
    by: f64,
    bw: f64,
    bh: f64,
) -> Option<f64> {
    match radius {
        ShapeRadius::Length(length) => length_value(length, if is_x { bw } else { bh }),
        ShapeRadius::ClosestSide | ShapeRadius::FarthestSide => {
            let closest = matches!(radius, ShapeRadius::ClosestSide);
            let distances = if is_x { [cx - bx, bx + bw - cx] } else { [cy - by, by + bh - cy] };
            Some(if closest { distances[0].min(distances[1]) } else { distances[0].max(distances[1]) })
        }
        ShapeRadius::ClosestCorner | ShapeRadius::FarthestCorner => {
            let closest = matches!(radius, ShapeRadius::ClosestCorner);
            let chosen = pick_corner(cx, cy, bx, by, bw, bh, closest);
            let component = if is_x { (cx - chosen.0).abs() } else { (cy - chosen.1).abs() };
            Some(component * SQRT_2)
        }
    }
}

fn resolve_polygon(fill_rule: FillRule, points: &[ShapePoint], bx: f64, by: f64, bw: f64, bh: f64) -> Option<ResolvedClipShape> {
    // 与 AIR resolveClipPath / resolveClipPathForBox 一致：不足 3 点的 polygon fail-closed。
    // 点数无上限：蓝图 §4.4 要求上游 4096 点域全域合法，不截断。
    if points.len() < 3 { return None; }
    let mut resolved = Vec::with_capacity(points.len());
    for point in points {
        let x = bx + length_value(point.x, bw)?;
        let y = by + length_value(point.y, bh)?;
        resolved.push(Point { x: to_f32(x)?, y: to_f32(y)? });
    }
    Some(ResolvedClipShape::Polygon { fill_rule, points: resolved })
}

/// AIR `clipShapeContainsPoint` 的边界相对容差（按边长的平方归一）。
const CONTAIN_RTOL: f64 = 1e-9;

fn point_on_segment(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64) -> bool {
    let dx = bx - ax;
    let dy = by - ay;
    let len2 = dx * dx + dy * dy;
    if !len2.is_finite() { return false; }
    if !(len2 > 0.0) { return px == ax && py == ay; }
    let cross = (px - ax) * dy - (py - ay) * dx;
    let dot = (px - ax) * dx + (py - ay) * dy;
    if !cross.is_finite() || !dot.is_finite() { return false; }
    if cross.abs() > CONTAIN_RTOL * len2 { return false; }
    dot >= 0.0 && dot <= len2
}

fn polygon_contains(points: &[Point], fill_rule: FillRule, px: f64, py: f64) -> bool {
    if points.len() < 3 { return false; }
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for point in points {
        let x = point.x as f64;
        let y = point.y as f64;
        if !x.is_finite() || !y.is_finite() { return false; }
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    if px < min_x || px > max_x || py < min_y || py > max_y { return false; }
    let count = points.len();
    let mut inside = false;
    let mut winding: i32 = 0;
    for i in 0..count {
        let j = if i == 0 { count - 1 } else { i - 1 };
        let xi = points[i].x as f64;
        let yi = points[i].y as f64;
        let xj = points[j].x as f64;
        let yj = points[j].y as f64;
        if point_on_segment(px, py, xj, yj, xi, yi) { return true; }
        match fill_rule {
            FillRule::EvenOdd => {
                // 半开 y 区间规则 `(yj > py) != (yi > py)`：水平射线穿过顶点时只计一次。
                if (yj > py) != (yi > py) {
                    let intersect_x = (xi - xj) * (py - yj) / (yi - yj) + xj;
                    if px < intersect_x { inside = !inside; }
                }
            }
            FillRule::NonZero => {
                let cross = (px - xj) * (yi - yj) - (py - yj) * (xi - xj);
                if !cross.is_finite() { return false; }
                if yj <= py {
                    if yi > py && cross > 0.0 { winding += 1; }
                } else if yi <= py && cross < 0.0 {
                    winding -= 1;
                }
            }
        }
    }
    match fill_rule {
        FillRule::EvenOdd => inside,
        FillRule::NonZero => winding != 0,
    }
}

fn inset_contains(rect: Rect, round: Option<&ResolvedRadii>, px: f64, py: f64) -> bool {
    let rx0 = rect.x as f64;
    let ry0 = rect.y as f64;
    let rw = rect.w as f64;
    let rh = rect.h as f64;
    if !rx0.is_finite() || !ry0.is_finite() || !rw.is_finite() || !rh.is_finite() || !(rw > 0.0) || !(rh > 0.0) {
        return false;
    }
    if px < rx0 || px > rx0 + rw || py < ry0 || py > ry0 + rh { return false; }
    let Some(radii) = round else { return true; };
    let hx = radii.horizontal;
    let vy = radii.vertical;
    let corners = [
        (hx[0], vy[0], rx0 + hx[0] as f64, ry0 + vy[0] as f64, px < rx0 + hx[0] as f64, py < ry0 + vy[0] as f64),
        (
            hx[1],
            vy[1],
            rx0 + rw - hx[1] as f64,
            ry0 + vy[1] as f64,
            px > rx0 + rw - hx[1] as f64,
            py < ry0 + vy[1] as f64,
        ),
        (
            hx[2],
            vy[2],
            rx0 + rw - hx[2] as f64,
            ry0 + rh - vy[2] as f64,
            px > rx0 + rw - hx[2] as f64,
            py > ry0 + rh - vy[2] as f64,
        ),
        (
            hx[3],
            vy[3],
            rx0 + hx[3] as f64,
            ry0 + rh - vy[3] as f64,
            px < rx0 + hx[3] as f64,
            py > ry0 + rh - vy[3] as f64,
        ),
    ];
    for (rx, ry, cx, cy, in_x, in_y) in corners {
        if !in_x || !in_y { continue; }
        let rx = rx as f64;
        let ry = ry as f64;
        if !rx.is_finite() || !ry.is_finite() || !(rx > 0.0) || !(ry > 0.0) { continue; }
        let dx = (px - cx) / rx;
        let dy = (py - cy) / ry;
        if !dx.is_finite() || !dy.is_finite() { return false; }
        if dx.hypot(dy) > 1.0 { return false; }
    }
    true
}

fn snap_unit(value: f64) -> f64 {
    if value.abs() < 1e-12 {
        0.0
    } else if (value - 1.0).abs() < 1e-12 {
        1.0
    } else if (value + 1.0).abs() < 1e-12 {
        -1.0
    } else {
        value
    }
}

fn push_raw(raw: &mut Vec<(f64, f64)>, x: f64, y: f64) {
    if let Some(&(lx, ly)) = raw.last() {
        if lx == x && ly == y { return; }
    }
    raw.push((x, y));
}

fn push_arc_raw(raw: &mut Vec<(f64, f64)>, cx: f64, cy: f64, rx: f64, ry: f64, start: f64, end: f64, segments: usize) {
    if !(rx > 0.0) || !(ry > 0.0) { return; }
    for step in 1..=segments {
        let t = step as f64 / segments as f64;
        let angle = start + (end - start) * t;
        let cos = snap_unit(angle.cos());
        let sin = snap_unit(angle.sin());
        push_raw(raw, cx + rx * cos, cy + ry * sin);
    }
}

fn finalize_polyline(raw: &[(f64, f64)]) -> Vec<Point> {
    let mut out: Vec<Point> = Vec::with_capacity(raw.len());
    for &(x, y) in raw {
        let Some(px) = to_f32(x) else { return Vec::new(); };
        let Some(py) = to_f32(y) else { return Vec::new(); };
        if let Some(last) = out.last() {
            if last.x == px && last.y == py { continue; }
        }
        out.push(Point { x: px, y: py });
    }
    if out.len() > 1 {
        let first = out[0];
        if let Some(last) = out.last() {
            if last.x == first.x && last.y == first.y {
                out.pop();
            }
        }
    }
    out
}

fn inset_polyline_raw(rect: Rect, round: Option<&ResolvedRadii>, segments: usize) -> Vec<(f64, f64)> {
    let x = rect.x as f64;
    let y = rect.y as f64;
    let w = rect.w as f64;
    let h = rect.h as f64;
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || !(w > 0.0) || !(h > 0.0) {
        return Vec::new();
    }
    let mut hx = [0.0f64; 4];
    let mut vy = [0.0f64; 4];
    if let Some(radii) = round {
        for i in 0..4 {
            let a = radii.horizontal[i] as f64;
            hx[i] = if a.is_finite() && a > 0.0 { a } else { 0.0 };
            let b = radii.vertical[i] as f64;
            vy[i] = if b.is_finite() && b > 0.0 { b } else { 0.0 };
        }
    }
    let (tlx, tly) = (hx[0], vy[0]);
    let (trx, try_) = (hx[1], vy[1]);
    let (brx, bry) = (hx[2], vy[2]);
    let (blx, bly) = (hx[3], vy[3]);
    let mut raw: Vec<(f64, f64)> = Vec::new();
    // 顺时针（屏幕坐标 y 向下）：上边 → 右上角弧 → 右边 → 右下角弧 → 下边 → 左下角弧 → 左边 → 左上角弧。
    push_raw(&mut raw, x + tlx, y);
    push_raw(&mut raw, x + w - trx, y);
    push_arc_raw(&mut raw, x + w - trx, y + try_, trx, try_, -FRAC_PI_2, 0.0, segments);
    push_raw(&mut raw, x + w, y + h - bry);
    push_arc_raw(&mut raw, x + w - brx, y + h - bry, brx, bry, 0.0, FRAC_PI_2, segments);
    push_raw(&mut raw, x + blx, y + h);
    push_arc_raw(&mut raw, x + blx, y + h - bly, blx, bly, FRAC_PI_2, PI, segments);
    push_raw(&mut raw, x, y + tly);
    push_arc_raw(&mut raw, x + tlx, y + tly, tlx, tly, PI, 3.0 * FRAC_PI_2, segments);
    raw
}

impl ResolvedClipShape {
    /// 形状的精确轴对齐包围盒；空形状（`None`、宽或高 <= 0、半径/轴长为 0、
    /// 顶点不足 3 个或坐标非有限的 polygon）返回 `None`。
    pub fn bounds(&self) -> Option<Rect> {
        match self {
            ResolvedClipShape::None => None,
            ResolvedClipShape::Inset { rect, .. } => {
                if !(rect.x.is_finite() && rect.y.is_finite() && rect.w.is_finite() && rect.h.is_finite()) {
                    return None;
                }
                if rect.w > 0.0 && rect.h > 0.0 { Some(*rect) } else { None }
            }
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                let cx = *center_x as f64;
                let cy = *center_y as f64;
                let r = *radius as f64;
                if !cx.is_finite() || !cy.is_finite() || !r.is_finite() || !(r > 0.0) { return None; }
                Some(Rect { x: to_f32(cx - r)?, y: to_f32(cy - r)?, w: to_f32(2.0 * r)?, h: to_f32(2.0 * r)? })
            }
            ResolvedClipShape::Ellipse { center_x, center_y, rx, ry } => {
                let cx = *center_x as f64;
                let cy = *center_y as f64;
                let rx = *rx as f64;
                let ry = *ry as f64;
                if !cx.is_finite() || !cy.is_finite() || !rx.is_finite() || !ry.is_finite() || !(rx > 0.0) || !(ry > 0.0) {
                    return None;
                }
                Some(Rect { x: to_f32(cx - rx)?, y: to_f32(cy - ry)?, w: to_f32(2.0 * rx)?, h: to_f32(2.0 * ry)? })
            }
            ResolvedClipShape::Polygon { points, .. } => {
                if points.len() < 3 { return None; }
                let mut min_x = f64::INFINITY;
                let mut min_y = f64::INFINITY;
                let mut max_x = f64::NEG_INFINITY;
                let mut max_y = f64::NEG_INFINITY;
                for point in points {
                    let x = point.x as f64;
                    let y = point.y as f64;
                    if !x.is_finite() || !y.is_finite() { return None; }
                    min_x = min_x.min(x);
                    min_y = min_y.min(y);
                    max_x = max_x.max(x);
                    max_y = max_y.max(y);
                }
                let w = max_x - min_x;
                let h = max_y - min_y;
                if !(w > 0.0) || !(h > 0.0) { return None; }
                Some(Rect { x: to_f32(min_x)?, y: to_f32(min_y)?, w: to_f32(w)?, h: to_f32(h)? })
            }
        }
    }

    /// 精确的点包含判定（解析二次曲线；多边形按 fill rule 环绕数）。
    /// 边界点算在内（与 AIR `clipShapeContainsPoint` 契约一致）；非有限坐标返回 false。
    pub fn contains_point(&self, x: f32, y: f32) -> bool {
        if !x.is_finite() || !y.is_finite() { return false; }
        let px = x as f64;
        let py = y as f64;
        match self {
            ResolvedClipShape::None => false,
            ResolvedClipShape::Inset { rect, round } => inset_contains(*rect, round.as_ref(), px, py),
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                let cx = *center_x as f64;
                let cy = *center_y as f64;
                let r = *radius as f64;
                if !cx.is_finite() || !cy.is_finite() || !r.is_finite() || !(r > 0.0) { return false; }
                (px - cx).hypot(py - cy) <= r
            }
            ResolvedClipShape::Ellipse { center_x, center_y, rx, ry } => {
                let cx = *center_x as f64;
                let cy = *center_y as f64;
                let rx = *rx as f64;
                let ry = *ry as f64;
                if !cx.is_finite() || !cy.is_finite() || !rx.is_finite() || !ry.is_finite() || !(rx > 0.0) || !(ry > 0.0) {
                    return false;
                }
                let dx = (px - cx) / rx;
                let dy = (py - cy) / ry;
                if !dx.is_finite() || !dy.is_finite() { return false; }
                dx.hypot(dy) <= 1.0
            }
            ResolvedClipShape::Polygon { fill_rule, points } => polygon_contains(points, *fill_rule, px, py),
        }
    }

    /// 把形状压平为闭合多边形轮廓（绝对 px 顶点，首点不在末尾重复），仅供后续
    /// stencil/纹理三角化使用；解析曲线的近似不影响 [`Self::contains_point`]。
    /// `max_curve_segments_per_quarter` 为每 90° 弧的最大分段数（0 按 1 处理）。
    /// 空形状返回空表；polygon 直接返回已解析顶点表（无截断）。
    pub fn to_polyline(&self, max_curve_segments_per_quarter: usize) -> Vec<Point> {
        let segments = max_curve_segments_per_quarter.max(1);
        match self {
            ResolvedClipShape::None => Vec::new(),
            ResolvedClipShape::Polygon { points, .. } => {
                if points.len() < 3 || points.iter().any(|p| !p.x.is_finite() || !p.y.is_finite()) {
                    return Vec::new();
                }
                points.clone()
            }
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                let cx = *center_x as f64;
                let cy = *center_y as f64;
                let r = *radius as f64;
                if !cx.is_finite() || !cy.is_finite() || !r.is_finite() || !(r > 0.0) { return Vec::new(); }
                let total = segments.saturating_mul(4);
                let mut raw: Vec<(f64, f64)> = Vec::with_capacity(total);
                for index in 0..total {
                    let angle = -FRAC_PI_2 + (index as f64) * (FRAC_PI_2 / segments as f64);
                    raw.push((cx + r * snap_unit(angle.cos()), cy + r * snap_unit(angle.sin())));
                }
                finalize_polyline(&raw)
            }
            ResolvedClipShape::Ellipse { center_x, center_y, rx, ry } => {
                let cx = *center_x as f64;
                let cy = *center_y as f64;
                let rx = *rx as f64;
                let ry = *ry as f64;
                if !cx.is_finite() || !cy.is_finite() || !rx.is_finite() || !ry.is_finite() || !(rx > 0.0) || !(ry > 0.0) {
                    return Vec::new();
                }
                let total = segments.saturating_mul(4);
                let mut raw: Vec<(f64, f64)> = Vec::with_capacity(total);
                for index in 0..total {
                    let angle = -FRAC_PI_2 + (index as f64) * (FRAC_PI_2 / segments as f64);
                    raw.push((cx + rx * snap_unit(angle.cos()), cy + ry * snap_unit(angle.sin())));
                }
                finalize_polyline(&raw)
            }
            ResolvedClipShape::Inset { rect, round } => {
                let raw = inset_polyline_raw(*rect, round.as_ref(), segments);
                finalize_polyline(&raw)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn px(value: f32) -> ShapeLength { ShapeLength::Px(value) }
    fn pct(value: f32) -> ShapeLength { ShapeLength::Percent(value) }
    fn box_rect(x: f32, y: f32, w: f32, h: f32) -> Rect { Rect { x, y, w, h } }
    fn point(x: f32, y: f32) -> ShapePoint { ShapePoint { x: px(x), y: px(y) } }
    fn kw(keyword: PositionKeyword) -> PositionComponent { PositionComponent::Keyword(keyword) }
    fn lp(length: ShapeLength) -> PositionComponent { PositionComponent::LengthPct(length) }
    fn edge(keyword: PositionKeyword, offset: ShapeLength) -> PositionComponent {
        PositionComponent::EdgeOffset { keyword, offset }
    }
    fn pos(x: PositionComponent, y: PositionComponent) -> ShapePosition { ShapePosition { x, y } }
    fn circle(radius: ShapeRadius, position: ShapePosition) -> SymbolicClipShape {
        SymbolicClipShape::Circle { radius, position }
    }
    fn ellipse(rx: ShapeRadius, ry: ShapeRadius, position: ShapePosition) -> SymbolicClipShape {
        SymbolicClipShape::Ellipse { rx, ry, position }
    }
    fn inset(top: ShapeLength, right: ShapeLength, bottom: ShapeLength, left: ShapeLength, round: Option<BorderRadii>) -> SymbolicClipShape {
        SymbolicClipShape::Inset { top, right, bottom, left, round }
    }
    fn polygon(fill_rule: FillRule, points: Vec<ShapePoint>) -> SymbolicClipShape {
        SymbolicClipShape::Polygon { fill_rule, points }
    }
    fn resolve(shape: SymbolicClipShape, border_box: Rect) -> ResolvedClipShape {
        resolve_clip_shape_for_box(&shape, border_box).expect("shape must resolve")
    }
    fn close(actual: f32, expected: f32, tolerance: f32, label: &str) {
        assert!(
            (actual - expected).abs() <= tolerance,
            "{label}: expected {expected}, got {actual} (tolerance {tolerance})"
        );
    }

    #[test]
    fn inset_px_offsets_resolve_against_border_box() {
        let shape = inset(px(5.0), px(10.0), px(15.0), px(20.0), None);
        let resolved = resolve(shape, box_rect(10.0, 20.0, 100.0, 80.0));
        match &resolved {
            ResolvedClipShape::Inset { rect, round } => {
                assert_eq!(*rect, box_rect(30.0, 25.0, 70.0, 60.0));
                assert_eq!(*round, None);
            }
            other => panic!("expected inset, got {other:?}"),
        }
        assert_eq!(resolved.bounds(), Some(box_rect(30.0, 25.0, 70.0, 60.0)));
        assert!(resolved.contains_point(30.0, 25.0));
        assert!(resolved.contains_point(100.0, 85.0), "boundary inclusive");
        assert!(!resolved.contains_point(100.1, 85.0));
        assert!(!resolved.contains_point(30.0, 24.9));
    }

    #[test]
    fn inset_percent_offsets_use_width_for_x_and_height_for_y() {
        let shape = inset(pct(10.0), pct(20.0), pct(30.0), pct(40.0), None);
        let resolved = resolve(shape, box_rect(0.0, 0.0, 200.0, 100.0));
        match &resolved {
            ResolvedClipShape::Inset { rect, .. } => {
                // top = 10% * 100 = 10, left = 40% * 200 = 80, w = 200 - 80 - 40 = 80, h = 100 - 10 - 30 = 60
                assert_eq!(*rect, box_rect(80.0, 10.0, 80.0, 60.0));
            }
            other => panic!("expected inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_negative_offsets_expand_beyond_border_box() {
        let shape = inset(px(-10.0), px(-10.0), px(-10.0), px(-10.0), None);
        let resolved = resolve(shape, box_rect(10.0, 10.0, 100.0, 50.0));
        match &resolved {
            ResolvedClipShape::Inset { rect, .. } => assert_eq!(*rect, box_rect(0.0, 0.0, 120.0, 70.0)),
            other => panic!("expected inset, got {other:?}"),
        }
        assert_eq!(resolved.bounds(), Some(box_rect(0.0, 0.0, 120.0, 70.0)));
        assert!(resolved.contains_point(0.0, 0.0));
        assert!(resolved.contains_point(5.0, 69.0));
        assert!(!resolved.contains_point(5.0, 71.0));
    }

    #[test]
    fn inset_round_percent_radii_resolve_per_axis_against_reference_box() {
        let single = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(pct(10.0)), vertical: None }),
        );
        let resolved = resolve(single, box_rect(0.0, 0.0, 200.0, 100.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [20.0, 20.0, 20.0, 20.0], "rx 10% of width 200");
                assert_eq!(radii.vertical, [10.0, 10.0, 10.0, 10.0], "ry 10% of height 100");
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
        let explicit = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii {
                horizontal: ShapeRadii4::all(pct(10.0)),
                vertical: Some(ShapeRadii4::all(pct(20.0))),
            }),
        );
        let resolved = resolve(explicit, box_rect(0.0, 0.0, 200.0, 100.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [20.0, 20.0, 20.0, 20.0]);
                assert_eq!(radii.vertical, [20.0, 20.0, 20.0, 20.0], "ry 20% of height 100");
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_round_global_overlap_scale_on_wide_short_box() {
        // 宽 200 高 40，四角 50px：顶部/底部 100 <= 200 不触发，左侧/右侧 100 > 40 → f = 0.4
        let shape = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(px(50.0)), vertical: None }),
        );
        let resolved = resolve(shape, box_rect(0.0, 0.0, 200.0, 40.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [20.0, 20.0, 20.0, 20.0], "uniform f=0.4 on all corners");
                assert_eq!(radii.vertical, [20.0, 20.0, 20.0, 20.0], "uniform f=0.4 on all corners");
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_round_global_overlap_scale_on_narrow_tall_box() {
        // 宽 40 高 200，四角 50px：顶部/底部 100 > 40 → f = 0.4
        let shape = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(px(50.0)), vertical: None }),
        );
        let resolved = resolve(shape, box_rect(0.0, 0.0, 40.0, 200.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [20.0, 20.0, 20.0, 20.0]);
                assert_eq!(radii.vertical, [20.0, 20.0, 20.0, 20.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
        // 水平 50px、垂直 20px：水平侧 100 > 40 → f = 0.4，垂直半径同样乘 0.4 → 8px
        let anisotropic = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii {
                horizontal: ShapeRadii4::all(px(50.0)),
                vertical: Some(ShapeRadii4::all(px(20.0))),
            }),
        );
        let resolved = resolve(anisotropic, box_rect(0.0, 0.0, 40.0, 200.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [20.0, 20.0, 20.0, 20.0]);
                assert_eq!(radii.vertical, [8.0, 8.0, 8.0, 8.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_round_scale_uses_inset_rect_dimensions_not_outer_box() {
        // 200x200 内缩 50px → inset rect 100x100；round 40px 两侧和 80 <= 100 → f=1
        let fits = inset(
            px(50.0),
            px(50.0),
            px(50.0),
            px(50.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(px(40.0)), vertical: None }),
        );
        let resolved = resolve(fits, box_rect(0.0, 0.0, 200.0, 200.0));
        match &resolved {
            ResolvedClipShape::Inset { rect, round: Some(radii) } => {
                assert_eq!(*rect, box_rect(50.0, 50.0, 100.0, 100.0));
                assert_eq!(radii.horizontal, [40.0, 40.0, 40.0, 40.0]);
                assert_eq!(radii.vertical, [40.0, 40.0, 40.0, 40.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
        // round 60px：两侧和 120 > 100 → f = 100/120，全部半径统一缩到 50px
        let scaled = inset(
            px(50.0),
            px(50.0),
            px(50.0),
            px(50.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(px(60.0)), vertical: None }),
        );
        let resolved = resolve(scaled, box_rect(0.0, 0.0, 200.0, 200.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [50.0, 50.0, 50.0, 50.0]);
                assert_eq!(radii.vertical, [50.0, 50.0, 50.0, 50.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
        // 百分比半径对参考盒（200x200）而非 inset rect（100x100）解析：10% → 20px 而非 10px
        let percent = inset(
            px(50.0),
            px(50.0),
            px(50.0),
            px(50.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(pct(10.0)), vertical: None }),
        );
        let resolved = resolve(percent, box_rect(0.0, 0.0, 200.0, 200.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [20.0, 20.0, 20.0, 20.0]);
                assert_eq!(radii.vertical, [20.0, 20.0, 20.0, 20.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_round_mixed_corner_radii_use_global_min_scale_not_per_corner_clamp() {
        // TL=80, TR=30, BR=10, BL=10（单组半径 → 垂直同值）：顶部和 110 > 100 → f = 100/110
        let shape = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii {
                horizontal: ShapeRadii4::new(px(80.0), px(30.0), px(10.0), px(10.0)),
                vertical: None,
            }),
        );
        let resolved = resolve(shape, box_rect(0.0, 0.0, 100.0, 100.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                let factor = 100.0 / 110.0;
                close(radii.horizontal[0], 80.0 * factor, 1e-3, "TL horizontal");
                close(radii.horizontal[1], 30.0 * factor, 1e-3, "TR horizontal");
                close(radii.horizontal[2], 10.0 * factor, 1e-3, "BR horizontal");
                close(radii.horizontal[3], 10.0 * factor, 1e-3, "BL horizontal");
                for index in 0..4 {
                    close(radii.vertical[index], radii.horizontal[index], 1e-5, "square box vertical==horizontal");
                }
                // 逐角独立钳制会把 TL 压到 100 - TR = 70；全局缩放必须保留 80*100/110 ≈ 72.727。
                close(radii.horizontal[0], 72.727_27, 1e-3, "TL not per-corner clamped to 70");
                assert!(radii.horizontal[0] > 71.0);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_round_negative_radius_clamps_to_zero() {
        let shape = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii {
                horizontal: ShapeRadii4::new(px(-5.0), px(10.0), px(0.0), pct(-10.0)),
                vertical: None,
            }),
        );
        let resolved = resolve(shape, box_rect(0.0, 0.0, 100.0, 100.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [0.0, 10.0, 0.0, 0.0]);
                assert_eq!(radii.vertical, [0.0, 10.0, 0.0, 0.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn inset_empty_when_insets_exceed_box() {
        let shape = inset(
            px(60.0),
            px(60.0),
            px(60.0),
            px(60.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(px(10.0)), vertical: None }),
        );
        let resolved = resolve(shape, box_rect(0.0, 0.0, 100.0, 50.0));
        match &resolved {
            ResolvedClipShape::Inset { rect, round } => {
                assert_eq!(*rect, box_rect(60.0, 60.0, -20.0, -70.0), "negative inset rect extent kept");
                match round {
                    Some(radii) => {
                        assert_eq!(radii.horizontal, [0.0; 4], "inner 0 size forces scale 0");
                        assert_eq!(radii.vertical, [0.0; 4]);
                    }
                    None => panic!("round must stay Some with zero radii"),
                }
            }
            other => panic!("expected inset, got {other:?}"),
        }
        assert_eq!(resolved.bounds(), None);
        assert!(!resolved.contains_point(10.0, 10.0));
        assert!(resolved.to_polyline(8).is_empty());
    }

    #[test]
    fn circle_default_center_and_explicit_px_radius() {
        let shape = circle(ShapeRadius::Length(px(25.0)), ShapePosition::center());
        let resolved = resolve(shape, box_rect(10.0, 20.0, 100.0, 60.0));
        match &resolved {
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                assert_eq!((*center_x, *center_y, *radius), (60.0, 50.0, 25.0));
            }
            other => panic!("expected circle, got {other:?}"),
        }
        assert_eq!(resolved.bounds(), Some(box_rect(35.0, 25.0, 50.0, 50.0)));
        assert!(resolved.contains_point(85.0, 50.0), "boundary inclusive");
        assert!(!resolved.contains_point(85.01, 50.0));
        assert!(resolved.contains_point(60.0, 50.0));
    }

    #[test]
    fn circle_percent_radius_uses_diagonal_formula() {
        let shape = circle(ShapeRadius::Length(pct(10.0)), ShapePosition::center());
        let resolved = resolve(shape, box_rect(0.0, 0.0, 300.0, 400.0));
        match &resolved {
            ResolvedClipShape::Circle { radius, .. } => {
                // hypot(300, 400) / sqrt(2) = 353.55339；10% = 35.355339（不是宽度的 30）
                close(*radius, 35.355_34, 1e-3, "diagonal percent radius");
            }
            other => panic!("expected circle, got {other:?}"),
        }
        let square = resolve(
            circle(ShapeRadius::Length(pct(50.0)), ShapePosition::center()),
            box_rect(0.0, 0.0, 200.0, 200.0),
        );
        match &square {
            ResolvedClipShape::Circle { radius, .. } => close(*radius, 100.0, 1e-3, "square 50% radius"),
            other => panic!("expected circle, got {other:?}"),
        }
    }

    #[test]
    fn circle_closest_side_and_farthest_side_at_center() {
        let box_rect_value = box_rect(0.0, 0.0, 200.0, 100.0);
        let closest = resolve(circle(ShapeRadius::ClosestSide, ShapePosition::center()), box_rect_value);
        match &closest {
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                assert_eq!((*center_x, *center_y), (100.0, 50.0));
                assert_eq!(*radius, 50.0);
            }
            other => panic!("expected circle, got {other:?}"),
        }
        let farthest = resolve(circle(ShapeRadius::FarthestSide, ShapePosition::center()), box_rect_value);
        match &farthest {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 100.0),
            other => panic!("expected circle, got {other:?}"),
        }
        // 非原点盒：box (10,20,100,60) 中心 (60,50)，四边距离 [50,50,30,30]
        let offset_closest = resolve(circle(ShapeRadius::ClosestSide, ShapePosition::center()), box_rect(10.0, 20.0, 100.0, 60.0));
        match &offset_closest {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 30.0),
            other => panic!("expected circle, got {other:?}"),
        }
        let offset_farthest = resolve(circle(ShapeRadius::FarthestSide, ShapePosition::center()), box_rect(10.0, 20.0, 100.0, 60.0));
        match &offset_farthest {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 50.0),
            other => panic!("expected circle, got {other:?}"),
        }
    }

    #[test]
    fn circle_closest_and_farthest_side_at_non_center_positions() {
        // 位置 left top → 中心 (0,0)：距离 [0,200,0,100] → closest 0，farthest 200
        let corner_pos = pos(kw(PositionKeyword::Left), kw(PositionKeyword::Top));
        let closest = resolve(circle(ShapeRadius::ClosestSide, corner_pos), box_rect(0.0, 0.0, 200.0, 100.0));
        match &closest {
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                assert_eq!((*center_x, *center_y, *radius), (0.0, 0.0, 0.0));
            }
            other => panic!("expected circle, got {other:?}"),
        }
        assert_eq!(closest.bounds(), None, "zero-radius circle is empty");
        assert!(!closest.contains_point(0.0, 0.0));
        let farthest = resolve(circle(ShapeRadius::FarthestSide, corner_pos), box_rect(0.0, 0.0, 200.0, 100.0));
        match &farthest {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 200.0),
            other => panic!("expected circle, got {other:?}"),
        }

        // 位置 right 20% bottom 10px → 中心 (200 - 40, 100 - 10) = (160, 90)
        // 四边距离 [160, 40, 90, 10] → closest 10，farthest 160
        let edge_pos = pos(edge(PositionKeyword::Right, pct(20.0)), edge(PositionKeyword::Bottom, px(10.0)));
        let closest = resolve(circle(ShapeRadius::ClosestSide, edge_pos), box_rect(0.0, 0.0, 200.0, 100.0));
        match &closest {
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                assert_eq!((*center_x, *center_y, *radius), (160.0, 90.0, 10.0));
            }
            other => panic!("expected circle, got {other:?}"),
        }
        let farthest = resolve(circle(ShapeRadius::FarthestSide, edge_pos), box_rect(0.0, 0.0, 200.0, 100.0));
        match &farthest {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 160.0),
            other => panic!("expected circle, got {other:?}"),
        }
        let explicit = resolve(circle(ShapeRadius::Length(px(20.0)), edge_pos), box_rect(0.0, 0.0, 200.0, 100.0));
        assert!(explicit.contains_point(180.0, 90.0));
        assert!(!explicit.contains_point(180.5, 90.0));
        assert!(explicit.contains_point(160.0, 70.0));
    }

    #[test]
    fn circle_corner_keywords_use_euclidean_corner_distance() {
        // box (0,0,100,100)，中心 (10,20)：四角距离 TL=22.3607, TR=92.1954, BL=80.6226, BR=120.4159
        let position = pos(lp(px(10.0)), lp(px(20.0)));
        let closest = resolve(circle(ShapeRadius::ClosestCorner, position), box_rect(0.0, 0.0, 100.0, 100.0));
        match &closest {
            ResolvedClipShape::Circle { radius, .. } => close(*radius, 22.360_68, 1e-3, "closest-corner"),
            other => panic!("expected circle, got {other:?}"),
        }
        let farthest = resolve(circle(ShapeRadius::FarthestCorner, position), box_rect(0.0, 0.0, 100.0, 100.0));
        match &farthest {
            ResolvedClipShape::Circle { radius, .. } => close(*radius, 120.415_94, 1e-3, "farthest-corner"),
            other => panic!("expected circle, got {other:?}"),
        }
        let centered = resolve(circle(ShapeRadius::ClosestCorner, ShapePosition::center()), box_rect(0.0, 0.0, 100.0, 100.0));
        match &centered {
            ResolvedClipShape::Circle { radius, .. } => close(*radius, 70.710_68, 1e-3, "centered closest-corner"),
            other => panic!("expected circle, got {other:?}"),
        }
    }

    #[test]
    fn circle_center_outside_box_clamps_negative_keyword_radius() {
        // 中心 (-50, 50)：四边距离 [-50, 150, 50, 50] → closest-side 为负 → 钳到 0（空形状）
        let position = pos(lp(px(-50.0)), kw(PositionKeyword::Center));
        let closest = resolve(circle(ShapeRadius::ClosestSide, position), box_rect(0.0, 0.0, 100.0, 100.0));
        match &closest {
            ResolvedClipShape::Circle { center_x, center_y, radius } => {
                assert_eq!((*center_x, *center_y, *radius), (-50.0, 50.0, 0.0));
            }
            other => panic!("expected circle, got {other:?}"),
        }
        assert_eq!(closest.bounds(), None);
        assert!(!closest.contains_point(-50.0, 50.0));
        let farthest = resolve(circle(ShapeRadius::FarthestSide, position), box_rect(0.0, 0.0, 100.0, 100.0));
        match &farthest {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 150.0),
            other => panic!("expected circle, got {other:?}"),
        }
        let negative_explicit = resolve(
            circle(ShapeRadius::Length(px(-12.0)), ShapePosition::center()),
            box_rect(0.0, 0.0, 100.0, 100.0),
        );
        match &negative_explicit {
            ResolvedClipShape::Circle { radius, .. } => assert_eq!(*radius, 0.0),
            other => panic!("expected circle, got {other:?}"),
        }
    }

    #[test]
    fn ellipse_percent_radii_resolve_against_width_and_height() {
        let shape = ellipse(ShapeRadius::Length(pct(25.0)), ShapeRadius::Length(pct(10.0)), ShapePosition::center());
        let resolved = resolve(shape, box_rect(0.0, 0.0, 200.0, 100.0));
        match &resolved {
            ResolvedClipShape::Ellipse { center_x, center_y, rx, ry } => {
                assert_eq!((*center_x, *center_y, *rx, *ry), (100.0, 50.0, 50.0, 10.0));
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
        assert_eq!(resolved.bounds(), Some(box_rect(50.0, 40.0, 100.0, 20.0)));
        assert!(resolved.contains_point(150.0, 50.0), "x-axis boundary inclusive");
        assert!(resolved.contains_point(50.0, 50.0), "left x-axis boundary inclusive");
        assert!(resolved.contains_point(100.0, 60.0), "y-axis boundary inclusive");
        assert!(resolved.contains_point(100.0, 50.0));
        assert!(!resolved.contains_point(150.1, 50.0));
        assert!(!resolved.contains_point(100.0, 60.1));
    }

    #[test]
    fn ellipse_closest_and_farthest_side_resolve_per_axis() {
        // 中心 (40,30)：x 方向 [40,160]，y 方向 [30,70]
        let position = pos(lp(px(40.0)), lp(px(30.0)));
        let closest = resolve(
            ellipse(ShapeRadius::ClosestSide, ShapeRadius::ClosestSide, position),
            box_rect(0.0, 0.0, 200.0, 100.0),
        );
        match &closest {
            ResolvedClipShape::Ellipse { rx, ry, .. } => {
                assert_eq!((*rx, *ry), (40.0, 30.0));
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
        let farthest = resolve(
            ellipse(ShapeRadius::FarthestSide, ShapeRadius::FarthestSide, position),
            box_rect(0.0, 0.0, 200.0, 100.0),
        );
        match &farthest {
            ResolvedClipShape::Ellipse { rx, ry, .. } => assert_eq!((*rx, *ry), (160.0, 70.0)),
            other => panic!("expected ellipse, got {other:?}"),
        }
        // right 20% bottom 10px → 中心 (160, 90)：x [160,40] → closest 40/farthest 160；y [90,10] → closest 10/farthest 90
        let edge_pos = pos(edge(PositionKeyword::Right, pct(20.0)), edge(PositionKeyword::Bottom, px(10.0)));
        let edge_closest = resolve(
            ellipse(ShapeRadius::ClosestSide, ShapeRadius::ClosestSide, edge_pos),
            box_rect(0.0, 0.0, 200.0, 100.0),
        );
        match &edge_closest {
            ResolvedClipShape::Ellipse { center_x, center_y, rx, ry } => {
                assert_eq!((*center_x, *center_y, *rx, *ry), (160.0, 90.0, 40.0, 10.0));
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
        let edge_farthest = resolve(
            ellipse(ShapeRadius::FarthestSide, ShapeRadius::FarthestSide, edge_pos),
            box_rect(0.0, 0.0, 200.0, 100.0),
        );
        match &edge_farthest {
            ResolvedClipShape::Ellipse { rx, ry, .. } => assert_eq!((*rx, *ry), (160.0, 90.0)),
            other => panic!("expected ellipse, got {other:?}"),
        }
    }

    #[test]
    fn ellipse_corner_keywords_scale_components_by_sqrt_two() {
        // box (0,0,100,100)，中心 (10,20)：最近角 TL(0,0) → rx=10√2, ry=20√2
        let position = pos(lp(px(10.0)), lp(px(20.0)));
        let closest = resolve(
            ellipse(ShapeRadius::ClosestCorner, ShapeRadius::ClosestCorner, position),
            box_rect(0.0, 0.0, 100.0, 100.0),
        );
        let sqrt_two = std::f64::consts::SQRT_2;
        match &closest {
            ResolvedClipShape::Ellipse { center_x, center_y, rx, ry } => {
                assert_eq!((*center_x, *center_y), (10.0, 20.0));
                close(*rx, (10.0 * sqrt_two) as f32, 1e-3, "closest-corner rx");
                close(*ry, (20.0 * sqrt_two) as f32, 1e-3, "closest-corner ry");
                // 所选角 (0,0) 必须落在椭圆上：(dx/rx)^2 + (dy/ry)^2 == 1
                let lhs = (10.0 / *rx as f64).powi(2) + (20.0 / *ry as f64).powi(2);
                assert!((lhs - 1.0).abs() < 1e-5, "ellipse passes through closest corner, lhs={lhs}");
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
        // 最远角 BR(100,100) → rx=90√2, ry=80√2
        let farthest = resolve(
            ellipse(ShapeRadius::FarthestCorner, ShapeRadius::FarthestCorner, position),
            box_rect(0.0, 0.0, 100.0, 100.0),
        );
        match &farthest {
            ResolvedClipShape::Ellipse { rx, ry, .. } => {
                close(*rx, (90.0 * sqrt_two) as f32, 1e-3, "farthest-corner rx");
                close(*ry, (80.0 * sqrt_two) as f32, 1e-3, "farthest-corner ry");
                let lhs = (90.0 / *rx as f64).powi(2) + (80.0 / *ry as f64).powi(2);
                assert!((lhs - 1.0).abs() < 1e-5, "ellipse passes through farthest corner, lhs={lhs}");
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
    }

    #[test]
    fn polygon_percent_and_px_map_against_nonzero_origin_box() {
        let box_rect_value = box_rect(100.0, 50.0, 200.0, 100.0);
        let rect_polygon = polygon(
            FillRule::NonZero,
            vec![
                ShapePoint::new(pct(0.0), pct(0.0)),
                ShapePoint::new(pct(100.0), pct(0.0)),
                ShapePoint::new(pct(100.0), pct(100.0)),
                ShapePoint::new(pct(0.0), pct(100.0)),
            ],
        );
        let resolved = resolve(rect_polygon, box_rect_value);
        match &resolved {
            ResolvedClipShape::Polygon { fill_rule, points } => {
                assert_eq!(*fill_rule, FillRule::NonZero);
                assert_eq!(
                    points.as_slice(),
                    &[
                        Point::new(100.0, 50.0),
                        Point::new(300.0, 50.0),
                        Point::new(300.0, 150.0),
                        Point::new(100.0, 150.0),
                    ]
                );
            }
            other => panic!("expected polygon, got {other:?}"),
        }
        assert_eq!(resolved.bounds(), Some(box_rect_value));
        assert!(resolved.contains_point(200.0, 100.0));
        assert!(resolved.contains_point(100.0, 50.0));
        assert!(!resolved.contains_point(50.0, 50.0));

        // px 与 % 混合映射：(25% , 50%) → (150,100)；(150px, 0%) → (250,50)；(100%, 40px) → (300,90)
        let mixed = polygon(
            FillRule::EvenOdd,
            vec![
                ShapePoint::new(pct(25.0), pct(50.0)),
                ShapePoint::new(px(150.0), pct(0.0)),
                ShapePoint::new(pct(100.0), px(40.0)),
            ],
        );
        let resolved = resolve(mixed, box_rect_value);
        match &resolved {
            ResolvedClipShape::Polygon { fill_rule, points } => {
                assert_eq!(*fill_rule, FillRule::EvenOdd);
                assert_eq!(
                    points.as_slice(),
                    &[Point::new(150.0, 100.0), Point::new(250.0, 50.0), Point::new(300.0, 90.0)]
                );
            }
            other => panic!("expected polygon, got {other:?}"),
        }
    }

    #[test]
    fn polygon_evenodd_vs_nonzero_overlapping_loops() {
        // 同一正方形环走两遍：内部环绕数 ±2 → nonzero 在内、evenodd 在外
        let points = vec![
            point(0.0, 0.0),
            point(100.0, 0.0),
            point(100.0, 100.0),
            point(0.0, 100.0),
            point(0.0, 0.0),
            point(100.0, 0.0),
            point(100.0, 100.0),
            point(0.0, 100.0),
        ];
        let nonzero = resolve(polygon(FillRule::NonZero, points.clone()), box_rect(0.0, 0.0, 200.0, 200.0));
        let evenodd = resolve(polygon(FillRule::EvenOdd, points), box_rect(0.0, 0.0, 200.0, 200.0));
        assert!(nonzero.contains_point(50.0, 50.0), "winding 2 is nonzero-inside");
        assert!(!evenodd.contains_point(50.0, 50.0), "2 crossings is evenodd-outside");
        assert!(!nonzero.contains_point(150.0, 150.0));
        assert!(!evenodd.contains_point(150.0, 150.0));
        assert!(nonzero.contains_point(100.0, 50.0), "boundary counts inside");
        assert!(evenodd.contains_point(100.0, 50.0));
    }

    #[test]
    fn polygon_evenodd_vs_nonzero_pentagram_center() {
        // 正五角星 {5/2}：中央五边形环绕数 ±2 → nonzero 内 / evenodd 外；顶点尖角两者都在内
        let points = vec![
            point(50.0, 0.0),
            point(79.389, 90.451),
            point(2.447, 34.549),
            point(97.553, 34.549),
            point(20.611, 90.451),
        ];
        let nonzero = resolve(polygon(FillRule::NonZero, points.clone()), box_rect(0.0, 0.0, 100.0, 100.0));
        let evenodd = resolve(polygon(FillRule::EvenOdd, points), box_rect(0.0, 0.0, 100.0, 100.0));
        assert!(nonzero.contains_point(50.0, 50.0), "pentagram center winding ±2");
        assert!(!evenodd.contains_point(50.0, 50.0), "pentagram center even crossing count");
        assert!(nonzero.contains_point(50.0, 5.0));
        assert!(evenodd.contains_point(50.0, 5.0));
        assert!(!nonzero.contains_point(0.0, 0.0));
        assert!(!evenodd.contains_point(0.0, 0.0));
    }

    #[test]
    fn polygon_bowtie_self_intersection_evenodd_and_nonzero_agree_in_lobes() {
        // 蝴蝶结 (0,0)-(100,100)-(100,0)-(0,100)：在 (50,50) 自交，左右两个三角瓣
        let points = vec![point(0.0, 0.0), point(100.0, 100.0), point(100.0, 0.0), point(0.0, 100.0)];
        let nonzero = resolve(polygon(FillRule::NonZero, points.clone()), box_rect(0.0, 0.0, 100.0, 100.0));
        let evenodd = resolve(polygon(FillRule::EvenOdd, points), box_rect(0.0, 0.0, 100.0, 100.0));
        for shape in [&nonzero, &evenodd] {
            assert!(shape.contains_point(75.0, 50.0), "right lobe is inside");
            assert!(shape.contains_point(25.0, 50.0), "left lobe is inside");
            assert!(shape.contains_point(90.0, 50.0));
            assert!(shape.contains_point(10.0, 50.0));
            assert!(shape.contains_point(50.0, 50.0), "self-intersection point is boundary");
            assert!(!shape.contains_point(50.0, 25.0), "top/bottom gaps are outside");
            assert!(!shape.contains_point(50.0, 75.0));
            assert!(!shape.contains_point(50.0, 0.0));
        }
    }

    #[test]
    fn polygon_half_open_edge_rule_is_deterministic_at_shared_vertices() {
        // L 形：(0,0)-(100,0)-(100,50)-(50,50)-(50,100)-(0,100)
        // 水平射线 y=50 恰好穿过凹角顶点 (50,50)，半开规则必须只计一次。
        let points = vec![
            point(0.0, 0.0),
            point(100.0, 0.0),
            point(100.0, 50.0),
            point(50.0, 50.0),
            point(50.0, 100.0),
            point(0.0, 100.0),
        ];
        let nonzero = resolve(polygon(FillRule::NonZero, points.clone()), box_rect(0.0, 0.0, 200.0, 200.0));
        let evenodd = resolve(polygon(FillRule::EvenOdd, points), box_rect(0.0, 0.0, 200.0, 200.0));
        for shape in [&nonzero, &evenodd] {
            assert!(shape.contains_point(25.0, 50.0), "ray through vertex (50,50) crosses once");
            assert!(shape.contains_point(75.0, 25.0));
            assert!(!shape.contains_point(75.0, 75.0), "notch is outside");
            assert!(shape.contains_point(50.0, 75.0), "boundary edge");
            assert!(shape.contains_point(75.0, 50.0), "boundary edge");
            assert!(shape.contains_point(50.0, 50.0), "vertex boundary");
            assert!(shape.contains_point(0.0, 0.0));
            assert!(shape.contains_point(100.0, 0.0));
            assert!(shape.contains_point(100.0, 50.0));
            assert!(shape.contains_point(50.0, 100.0));
            assert!(shape.contains_point(0.0, 100.0));
            assert!(!shape.contains_point(-1.0, 50.0));
            assert!(!shape.contains_point(25.0, 101.0));
        }
    }

    #[test]
    fn polygon_500_vertices_resolve_without_truncation() {
        let count = 500usize;
        let mut input = Vec::with_capacity(count);
        for index in 0..count {
            let angle = 2.0 * std::f64::consts::PI * index as f64 / count as f64;
            let x = (100.0 + 80.0 * angle.cos()) as f32;
            let y = (100.0 + 80.0 * angle.sin()) as f32;
            input.push(point(x, y));
        }
        let resolved = resolve(polygon(FillRule::NonZero, input.clone()), box_rect(0.0, 0.0, 200.0, 200.0));
        match &resolved {
            ResolvedClipShape::Polygon { points, .. } => {
                assert_eq!(points.len(), 500, "500 vertices must not be truncated");
                for (index, (out, original)) in points.iter().zip(input.iter()).enumerate() {
                    match (original.x, original.y) {
                        (ShapeLength::Px(x), ShapeLength::Px(y)) => {
                            assert_eq!(out.x, x, "vertex {index} x preserved");
                            assert_eq!(out.y, y, "vertex {index} y preserved");
                        }
                        _ => unreachable!(),
                    }
                }
            }
            other => panic!("expected polygon, got {other:?}"),
        }
        assert!(resolved.contains_point(100.0, 100.0));
        assert!(!resolved.contains_point(0.0, 0.0));
        let bounds = resolved.bounds().expect("ring has bounds");
        close(bounds.x, 20.0, 0.5, "ring min x");
        close(bounds.y, 20.0, 0.5, "ring min y");
        close(bounds.w, 160.0, 1.0, "ring width");
        close(bounds.h, 160.0, 1.0, "ring height");
        assert_eq!(resolved.to_polyline(4).len(), 500);
    }

    #[test]
    fn polygon_4096_vertices_and_beyond_resolve_without_point_cap() {
        for count in [4096usize, 5000usize] {
            let mut input = Vec::with_capacity(count);
            for index in 0..count {
                let angle = 2.0 * std::f64::consts::PI * index as f64 / count as f64;
                input.push(point(
                    (50.0 + 40.0 * angle.cos()) as f32,
                    (50.0 + 40.0 * angle.sin()) as f32,
                ));
            }
            let resolved = resolve(polygon(FillRule::NonZero, input), box_rect(0.0, 0.0, 100.0, 100.0));
            match &resolved {
                ResolvedClipShape::Polygon { points, .. } => {
                    assert_eq!(points.len(), count, "no point-count cap at {count} vertices");
                }
                other => panic!("expected polygon, got {other:?}"),
            }
            assert!(resolved.contains_point(50.0, 50.0));
            let bounds = resolved.bounds().expect("ring has bounds");
            assert!(bounds.w > 79.0 && bounds.w <= 80.0);
            assert!(bounds.h > 79.0 && bounds.h <= 80.0);
        }
    }

    #[test]
    fn polygon_with_fewer_than_three_points_is_rejected() {
        let border = box_rect(0.0, 0.0, 100.0, 100.0);
        for count in 0..3usize {
            let points: Vec<ShapePoint> = (0..count).map(|index| point(index as f32 * 10.0, 0.0)).collect();
            assert!(
                resolve_clip_shape_for_box(&polygon(FillRule::NonZero, points), border).is_none(),
                "polygon with {count} points must fail closed"
            );
        }
        // 3 点共线合法解析但面积为零 → bounds None、contains false
        let collinear = resolve(
            polygon(FillRule::NonZero, vec![point(10.0, 10.0), point(20.0, 10.0), point(30.0, 10.0)]),
            border,
        );
        assert_eq!(collinear.bounds(), None);
        assert!(!collinear.contains_point(20.0, 20.0));
    }

    #[test]
    fn non_finite_and_overflowing_inputs_are_rejected() {
        let base = box_rect(0.0, 0.0, 100.0, 100.0);
        let bad_boxes = [
            box_rect(f32::NAN, 0.0, 100.0, 100.0),
            box_rect(0.0, f32::INFINITY, 100.0, 100.0),
            box_rect(0.0, 0.0, f32::NAN, 100.0),
            box_rect(0.0, 0.0, 100.0, f32::NEG_INFINITY),
            box_rect(0.0, 0.0, 0.0, 100.0),
            box_rect(0.0, 0.0, 100.0, 0.0),
            box_rect(0.0, 0.0, -10.0, 100.0),
            box_rect(0.0, 0.0, 100.0, -5.0),
        ];
        let inset_shape = inset(px(1.0), px(1.0), px(1.0), px(1.0), None);
        let circle_shape = circle(ShapeRadius::Length(px(5.0)), ShapePosition::center());
        let polygon_shape = polygon(FillRule::NonZero, vec![point(0.0, 0.0), point(10.0, 0.0), point(10.0, 10.0)]);
        for border in bad_boxes {
            assert!(resolve_clip_shape_for_box(&inset_shape, border).is_none(), "inset box {border:?}");
            assert!(resolve_clip_shape_for_box(&circle_shape, border).is_none(), "circle box {border:?}");
            assert!(resolve_clip_shape_for_box(&polygon_shape, border).is_none(), "polygon box {border:?}");
            assert_eq!(
                resolve_clip_shape_for_box(&SymbolicClipShape::None, border),
                Some(ResolvedClipShape::None),
                "None shape ignores box validity"
            );
        }
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let bad_inset = inset(px(bad), px(0.0), px(0.0), px(0.0), None);
            assert!(resolve_clip_shape_for_box(&bad_inset, base).is_none());
            let bad_percent = inset(pct(bad), px(0.0), px(0.0), px(0.0), None);
            assert!(resolve_clip_shape_for_box(&bad_percent, base).is_none());
            let bad_round = inset(
                px(0.0),
                px(0.0),
                px(0.0),
                px(0.0),
                Some(BorderRadii { horizontal: ShapeRadii4::all(px(bad)), vertical: None }),
            );
            assert!(resolve_clip_shape_for_box(&bad_round, base).is_none());
            let bad_position = circle(ShapeRadius::Length(px(5.0)), pos(lp(pct(bad)), kw(PositionKeyword::Center)));
            assert!(resolve_clip_shape_for_box(&bad_position, base).is_none());
            let bad_edge_offset = circle(ShapeRadius::Length(px(5.0)), pos(edge(PositionKeyword::Right, px(bad)), kw(PositionKeyword::Center)));
            assert!(resolve_clip_shape_for_box(&bad_edge_offset, base).is_none());
            let bad_polygon = polygon(FillRule::NonZero, vec![point(0.0, 0.0), point(10.0, bad), point(10.0, 10.0)]);
            assert!(resolve_clip_shape_for_box(&bad_polygon, base).is_none());
            let bad_circle_radius = circle(ShapeRadius::Length(px(bad)), ShapePosition::center());
            assert!(resolve_clip_shape_for_box(&bad_circle_radius, base).is_none());
            let bad_ellipse_radius = ellipse(ShapeRadius::Length(pct(bad)), ShapeRadius::Length(px(5.0)), ShapePosition::center());
            assert!(resolve_clip_shape_for_box(&bad_ellipse_radius, base).is_none());
        }
        // 有限 f32 输入但解析结果溢出 f32：盒原点 3e38 + 左偏移 1e38 = 4e38 → f32 Inf → 拒绝
        let overflow_inset = inset(px(0.0), px(0.0), px(0.0), px(1.0e38), None);
        assert!(resolve_clip_shape_for_box(&overflow_inset, box_rect(3.0e38, 0.0, 10.0, 10.0)).is_none());
        let overflow_polygon = polygon(
            FillRule::NonZero,
            vec![
                ShapePoint::new(pct(0.0), pct(0.0)),
                ShapePoint::new(pct(100.0), pct(0.0)),
                ShapePoint::new(pct(0.0), pct(100.0)),
            ],
        );
        assert!(resolve_clip_shape_for_box(&overflow_polygon, box_rect(3.0e38, 0.0, 3.0e38, 10.0)).is_none());
    }

    #[test]
    fn degenerate_box_rejects_shapes_and_none_shape_stays_none() {
        let degenerate = box_rect(5.0, 5.0, 0.0, 0.0);
        assert_eq!(
            resolve_clip_shape_for_box(&SymbolicClipShape::None, degenerate),
            Some(ResolvedClipShape::None)
        );
        let resolved_none = resolve_clip_shape_for_box(&SymbolicClipShape::None, box_rect(0.0, 0.0, 10.0, 10.0)).unwrap();
        assert_eq!(resolved_none.bounds(), None);
        assert!(!resolved_none.contains_point(0.0, 0.0));
        assert!(resolved_none.to_polyline(8).is_empty());
        assert!(resolve_clip_shape_for_box(&inset(px(0.0), px(0.0), px(0.0), px(0.0), None), box_rect(0.0, 0.0, 0.0, 10.0)).is_none());
        assert!(resolve_clip_shape_for_box(&circle(ShapeRadius::ClosestSide, ShapePosition::center()), box_rect(0.0, 0.0, 10.0, 0.0)).is_none());
        assert!(resolve_clip_shape_for_box(&polygon(FillRule::NonZero, vec![point(0.0, 0.0), point(1.0, 0.0), point(0.0, 1.0)]), box_rect(0.0, 0.0, -1.0, 10.0)).is_none());
    }

    #[test]
    fn rect_and_xywh_resolve_to_canonical_inset_geometry() {
        // rect(top right bottom left) on (10,10,100,80)：left=20→x=30，top=10→y=20，w=80-20=60，h=60-10=50
        let rect_shape = SymbolicClipShape::Rect {
            top: px(10.0),
            right: px(80.0),
            bottom: px(60.0),
            left: px(20.0),
            round: None,
        };
        let resolved = resolve(rect_shape, box_rect(10.0, 10.0, 100.0, 80.0));
        match &resolved {
            ResolvedClipShape::Inset { rect, round } => {
                assert_eq!(*rect, box_rect(30.0, 20.0, 60.0, 50.0));
                assert_eq!(*round, None);
            }
            other => panic!("expected inset, got {other:?}"),
        }

        // right < left → 宽度钳到 0（CSS rect(): right = max(right, left)），空形状
        let clamped = resolve(
            SymbolicClipShape::Rect { top: px(30.0), right: px(20.0), bottom: px(60.0), left: px(50.0), round: None },
            box_rect(0.0, 0.0, 100.0, 100.0),
        );
        match &clamped {
            ResolvedClipShape::Inset { rect, .. } => {
                assert_eq!(*rect, box_rect(50.0, 30.0, 0.0, 30.0));
            }
            other => panic!("expected inset, got {other:?}"),
        }
        assert_eq!(clamped.bounds(), None);
        assert!(!clamped.contains_point(50.0, 40.0));

        // 百分比：200x100 上 top 25% right 75% bottom 75% left 25% → (50,25,100,50)
        let pct_rect = resolve(
            SymbolicClipShape::Rect { top: pct(25.0), right: pct(75.0), bottom: pct(75.0), left: pct(25.0), round: None },
            box_rect(0.0, 0.0, 200.0, 100.0),
        );
        match &pct_rect {
            ResolvedClipShape::Inset { rect, .. } => assert_eq!(*rect, box_rect(50.0, 25.0, 100.0, 50.0)),
            other => panic!("expected inset, got {other:?}"),
        }

        // xywh(x y w h) on (10,20,200,100)：x=20px→30，y=10%→30，w=50%→100，h=30px→30
        let xywh = resolve(
            SymbolicClipShape::Xywh { x: px(20.0), y: pct(10.0), w: pct(50.0), h: px(30.0), round: None },
            box_rect(10.0, 20.0, 200.0, 100.0),
        );
        match &xywh {
            ResolvedClipShape::Inset { rect, round } => {
                assert_eq!(*rect, box_rect(30.0, 30.0, 100.0, 30.0));
                assert_eq!(*round, None);
            }
            other => panic!("expected inset, got {other:?}"),
        }

        // xywh round 20px：rect 100x30 左右角和 40 > 30 → f = 30/40 = 0.75 → 半径 15px
        let xywh_round = resolve(
            SymbolicClipShape::Xywh {
                x: px(20.0),
                y: pct(10.0),
                w: pct(50.0),
                h: px(30.0),
                round: Some(BorderRadii { horizontal: ShapeRadii4::all(px(20.0)), vertical: None }),
            },
            box_rect(10.0, 20.0, 200.0, 100.0),
        );
        match &xywh_round {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [15.0, 15.0, 15.0, 15.0]);
                assert_eq!(radii.vertical, [15.0, 15.0, 15.0, 15.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }

        // xywh 负宽（calc 可求值出负）：fail-closed；w=0 合法但为空形状
        let negative_w = SymbolicClipShape::Xywh { x: px(0.0), y: px(0.0), w: px(-5.0), h: px(10.0), round: None };
        assert!(resolve_clip_shape_for_box(&negative_w, box_rect(0.0, 0.0, 100.0, 100.0)).is_none());
        let zero_w = resolve(
            SymbolicClipShape::Xywh { x: px(0.0), y: px(0.0), w: px(0.0), h: px(10.0), round: None },
            box_rect(0.0, 0.0, 100.0, 100.0),
        );
        assert_eq!(zero_w.bounds(), None);
    }

    #[test]
    fn apply_global_radius_scale_and_factor_helpers() {
        assert_eq!(global_radius_scale(200.0, 100.0, [10.0; 4], [10.0; 4]), 1.0);
        close(global_radius_scale(200.0, 40.0, [50.0; 4], [50.0; 4]), 0.4, 1e-6, "wide-short factor");
        close(global_radius_scale(40.0, 200.0, [50.0; 4], [50.0; 4]), 0.4, 1e-6, "narrow-tall factor");
        close(
            global_radius_scale(100.0, 100.0, [80.0, 30.0, 10.0, 10.0], [80.0, 30.0, 10.0, 10.0]),
            100.0 / 110.0,
            1e-6,
            "mixed factor",
        );
        assert_eq!(global_radius_scale(0.0, 0.0, [0.0; 4], [0.0; 4]), 1.0, "no positive sum ignores factor");
        assert_eq!(global_radius_scale(0.0, 100.0, [5.0; 4], [5.0; 4]), 0.0, "zero edge collapses radii");
        assert_eq!(global_radius_scale(f32::NAN, 100.0, [5.0; 4], [5.0; 4]), 0.0, "non-finite width sanitized to 0");
        assert_eq!(global_radius_scale(100.0, 100.0, [-5.0; 4], [f32::NAN; 4]), 1.0, "negative/non-finite radii sanitized");

        let mut horizontal = [80.0f32, 30.0, 10.0, 10.0];
        let mut vertical = [40.0f32, 20.0, 60.0, 0.0];
        let factor = apply_global_radius_scale(100.0, 100.0, &mut horizontal, &mut vertical);
        close(factor, 100.0 / 110.0, 1e-6, "applied factor");
        let expected = 100.0 / 110.0;
        close(horizontal[0], (80.0 * expected) as f32, 1e-4, "h TL");
        close(horizontal[1], (30.0 * expected) as f32, 1e-4, "h TR");
        close(horizontal[2], (10.0 * expected) as f32, 1e-4, "h BR");
        close(horizontal[3], (10.0 * expected) as f32, 1e-4, "h BL");
        close(vertical[0], (40.0 * expected) as f32, 1e-4, "v TL");
        close(vertical[1], (20.0 * expected) as f32, 1e-4, "v TR");
        close(vertical[2], (60.0 * expected) as f32, 1e-4, "v BR");
        assert_eq!(vertical[3], 0.0, "zero radius stays zero");

        let mut h_sanitize = [-5.0f32, f32::NAN, 10.0, 10.0];
        let mut v_sanitize = [f32::INFINITY, 5.0, 5.0, 5.0];
        let factor = apply_global_radius_scale(100.0, 100.0, &mut h_sanitize, &mut v_sanitize);
        assert_eq!(factor, 1.0);
        assert_eq!(h_sanitize, [0.0, 0.0, 10.0, 10.0]);
        assert_eq!(v_sanitize, [0.0, 5.0, 5.0, 5.0]);
    }

    #[test]
    fn inset_contains_point_handles_exact_rounded_corners() {
        // 100x100 四角 20px 圆角
        let square_round = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(px(20.0)), vertical: None }),
        );
        let resolved = resolve(square_round, box_rect(0.0, 0.0, 100.0, 100.0));
        assert!(resolved.contains_point(50.0, 50.0));
        assert!(resolved.contains_point(20.0, 0.0), "TL arc top endpoint");
        assert!(resolved.contains_point(0.0, 20.0), "TL arc left endpoint");
        assert!(resolved.contains_point(50.0, 0.0), "top edge");
        assert!(resolved.contains_point(0.0, 50.0), "left edge");
        assert!(resolved.contains_point(100.0, 50.0), "right edge boundary");
        assert!(resolved.contains_point(10.0, 10.0), "inside TL arc");
        assert!(!resolved.contains_point(4.0, 4.0), "outside TL arc");
        assert!(!resolved.contains_point(5.0, 5.0), "outside TL arc (0.75,0.75 → 1.06)");
        assert!(!resolved.contains_point(0.0, 0.0), "rounded corner cut away");
        assert!(!resolved.contains_point(100.0, 100.0), "rounded BR corner cut away");
        assert!(resolved.contains_point(80.0, 100.0), "BR arc bottom endpoint");
        assert!(resolved.contains_point(100.0, 80.0), "BR arc right endpoint");

        // 非圆角椭圆 rx=40 / ry=20：TL 中心 (40,20)
        let anisotropic = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii {
                horizontal: ShapeRadii4::all(px(40.0)),
                vertical: Some(ShapeRadii4::all(px(20.0))),
            }),
        );
        let resolved = resolve(anisotropic, box_rect(0.0, 0.0, 100.0, 100.0));
        assert!(resolved.contains_point(40.0, 0.0), "TL arc top endpoint at x=rx");
        assert!(resolved.contains_point(0.0, 20.0), "TL arc left endpoint at y=ry");
        assert!(!resolved.contains_point(0.0, 0.0));
        assert!(resolved.contains_point(20.0, 5.0), "(-0.5,-0.75) → hypot 0.901 inside");
        assert!(!resolved.contains_point(10.0, 5.0), "(-0.75,-0.75) → 1.06 outside");

        // 每角不同半径：[TL 20, TR 10, BR 30, BL 0]（方盒单组半径）
        let mixed = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii {
                horizontal: ShapeRadii4::new(px(20.0), px(10.0), px(30.0), px(0.0)),
                vertical: None,
            }),
        );
        let resolved = resolve(mixed, box_rect(0.0, 0.0, 100.0, 100.0));
        assert!(resolved.contains_point(95.0, 5.0), "TR center (90,10), (0.5,-0.5) inside");
        assert!(!resolved.contains_point(99.0, 1.0), "TR center (90,10), (0.9,-0.9) outside");
        assert!(resolved.contains_point(0.0, 0.0) == false, "TL rounded 20 cuts (0,0)");
        assert!(resolved.contains_point(0.0, 100.0), "BL radius 0 keeps square corner");
        assert!(resolved.contains_point(1.0, 99.0), "BL square corner nearby inside");
    }

    #[test]
    fn circle_and_ellipse_contains_point_boundaries() {
        let circle_shape = ResolvedClipShape::Circle { center_x: 50.0, center_y: 50.0, radius: 10.0 };
        assert!(circle_shape.contains_point(60.0, 50.0));
        assert!(circle_shape.contains_point(40.0, 50.0));
        assert!(circle_shape.contains_point(50.0, 60.0));
        assert!(circle_shape.contains_point(50.0, 40.0));
        assert!(circle_shape.contains_point(50.0, 50.0));
        assert!(circle_shape.contains_point(56.0, 56.0));
        assert!(!circle_shape.contains_point(58.0, 58.0));
        assert!(!circle_shape.contains_point(61.0, 50.0));
        assert!(!circle_shape.contains_point(f32::NAN, 50.0));
        assert!(!circle_shape.contains_point(f32::INFINITY, 50.0));

        let ellipse_shape = ResolvedClipShape::Ellipse { center_x: 50.0, center_y: 50.0, rx: 20.0, ry: 10.0 };
        assert!(ellipse_shape.contains_point(70.0, 50.0));
        assert!(ellipse_shape.contains_point(30.0, 50.0));
        assert!(ellipse_shape.contains_point(50.0, 60.0));
        assert!(ellipse_shape.contains_point(50.0, 40.0));
        assert!(ellipse_shape.contains_point(50.0, 50.0));
        assert!(ellipse_shape.contains_point(61.0, 57.0));
        assert!(!ellipse_shape.contains_point(64.0, 58.0));
        assert!(!ellipse_shape.contains_point(71.0, 50.0));
        assert!(!ellipse_shape.contains_point(50.0, 61.0));
        assert!(!ResolvedClipShape::Ellipse { center_x: 50.0, center_y: 50.0, rx: 0.0, ry: 10.0 }.contains_point(50.0, 50.0));
        assert!(!ResolvedClipShape::Ellipse { center_x: 50.0, center_y: 50.0, rx: 10.0, ry: 0.0 }.contains_point(50.0, 50.0));
    }

    #[test]
    fn to_polyline_flattens_curves_and_preserves_polygons() {
        let circle_shape = ResolvedClipShape::Circle { center_x: 50.0, center_y: 50.0, radius: 10.0 };
        let points = circle_shape.to_polyline(8);
        assert_eq!(points.len(), 32);
        assert_eq!(points[0], Point::new(50.0, 40.0));
        assert_eq!(points[8], Point::new(60.0, 50.0));
        assert_eq!(points[16], Point::new(50.0, 60.0));
        assert_eq!(points[24], Point::new(40.0, 50.0));
        for point in &points {
            let distance = ((point.x - 50.0).powi(2) + (point.y - 50.0).powi(2)).sqrt();
            close(distance, 10.0, 1e-3, "circle polyline radius");
        }
        let coarse = circle_shape.to_polyline(0);
        assert_eq!(coarse, vec![Point::new(50.0, 40.0), Point::new(60.0, 50.0), Point::new(50.0, 60.0), Point::new(40.0, 50.0)]);

        let ellipse_shape = ResolvedClipShape::Ellipse { center_x: 50.0, center_y: 50.0, rx: 20.0, ry: 10.0 };
        let points = ellipse_shape.to_polyline(4);
        assert_eq!(points.len(), 16);
        assert_eq!(points[0], Point::new(50.0, 40.0));
        assert_eq!(points[4], Point::new(70.0, 50.0));
        assert_eq!(points[8], Point::new(50.0, 60.0));
        assert_eq!(points[12], Point::new(30.0, 50.0));

        let polygon_shape = ResolvedClipShape::Polygon {
            fill_rule: FillRule::NonZero,
            points: vec![Point::new(0.0, 0.0), Point::new(10.0, 0.0), Point::new(10.0, 10.0)],
        };
        assert_eq!(polygon_shape.to_polyline(4), polygon_shape_polyline());

        let plain_rect = ResolvedClipShape::Inset { rect: box_rect(10.0, 20.0, 30.0, 40.0), round: None };
        assert_eq!(
            plain_rect.to_polyline(4),
            vec![
                Point::new(10.0, 20.0),
                Point::new(40.0, 20.0),
                Point::new(40.0, 60.0),
                Point::new(10.0, 60.0),
            ]
        );

        let rounded = ResolvedClipShape::Inset {
            rect: box_rect(0.0, 0.0, 100.0, 100.0),
            round: Some(ResolvedRadii { horizontal: [20.0; 4], vertical: [20.0; 4] }),
        };
        let points = rounded.to_polyline(4);
        assert_eq!(points.len(), 20);
        assert_eq!(points[0], Point::new(20.0, 0.0));
        assert!(points.contains(&Point::new(100.0, 20.0)));
        assert!(points.contains(&Point::new(80.0, 100.0)));
        assert!(points.contains(&Point::new(0.0, 80.0)));
        assert!(!points.contains(&Point::new(0.0, 0.0)), "rounded corner cut away");
        assert!(points.iter().all(|p| p.x >= 0.0 && p.x <= 100.0 && p.y >= 0.0 && p.y <= 100.0));

        assert!(ResolvedClipShape::None.to_polyline(4).is_empty());
        assert!(ResolvedClipShape::Circle { center_x: 0.0, center_y: 0.0, radius: 0.0 }.to_polyline(4).is_empty());
        assert!(ResolvedClipShape::Inset { rect: box_rect(0.0, 0.0, 0.0, 10.0), round: None }.to_polyline(4).is_empty());
    }

    fn polygon_shape_polyline() -> Vec<Point> {
        vec![Point::new(0.0, 0.0), Point::new(10.0, 0.0), Point::new(10.0, 10.0)]
    }

    #[test]
    fn position_normalization_matches_two_and_four_value_forms() {
        let center = kw(PositionKeyword::Center);
        assert_eq!(ShapePosition::from_components(&[]), None);
        assert_eq!(
            ShapePosition::from_components(&[lp(pct(20.0))]),
            Some(pos(lp(pct(20.0)), center))
        );
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Top)]),
            Some(pos(center, kw(PositionKeyword::Top)))
        );
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Left)]),
            Some(pos(kw(PositionKeyword::Left), center))
        );
        // 2 值：关键词对可换序
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Left), kw(PositionKeyword::Top)]),
            Some(pos(kw(PositionKeyword::Left), kw(PositionKeyword::Top)))
        );
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Bottom), kw(PositionKeyword::Right)]),
            Some(pos(kw(PositionKeyword::Right), kw(PositionKeyword::Bottom)))
        );
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Top), center]),
            Some(pos(center, kw(PositionKeyword::Top)))
        );
        // 2 值：第一横轴、第二纵轴
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Right), lp(pct(20.0))]),
            Some(pos(kw(PositionKeyword::Right), lp(pct(20.0))))
        );
        assert_eq!(
            ShapePosition::from_components(&[lp(px(10.0)), kw(PositionKeyword::Bottom)]),
            Some(pos(lp(px(10.0)), kw(PositionKeyword::Bottom)))
        );
        assert_eq!(
            ShapePosition::from_components(&[lp(px(10.0)), lp(pct(50.0))]),
            Some(pos(lp(px(10.0)), lp(pct(50.0))))
        );
        assert_eq!(ShapePosition::from_components(&[kw(PositionKeyword::Left), kw(PositionKeyword::Right)]), None);
        assert_eq!(ShapePosition::from_components(&[kw(PositionKeyword::Top), lp(px(10.0))]), None);
        assert_eq!(ShapePosition::from_components(&[lp(px(10.0)), kw(PositionKeyword::Left)]), None);
        // 3 值：一组边关键词+偏移 + 另一轴单值
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Right), lp(pct(20.0)), center]),
            Some(pos(edge(PositionKeyword::Right, pct(20.0)), center))
        );
        assert_eq!(
            ShapePosition::from_components(&[center, kw(PositionKeyword::Bottom), lp(px(10.0))]),
            Some(pos(center, edge(PositionKeyword::Bottom, px(10.0))))
        );
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Left), lp(px(10.0)), kw(PositionKeyword::Top)]),
            Some(pos(edge(PositionKeyword::Left, px(10.0)), kw(PositionKeyword::Top)))
        );
        assert_eq!(
            ShapePosition::from_components(&[kw(PositionKeyword::Left), kw(PositionKeyword::Right), lp(px(10.0))]),
            None
        );
        // 4 值：横纵轴各一组，顺序任意
        assert_eq!(
            ShapePosition::from_components(&[
                kw(PositionKeyword::Right),
                lp(pct(20.0)),
                kw(PositionKeyword::Bottom),
                lp(px(10.0)),
            ]),
            Some(pos(
                edge(PositionKeyword::Right, pct(20.0)),
                edge(PositionKeyword::Bottom, px(10.0))
            ))
        );
        assert_eq!(
            ShapePosition::from_components(&[
                kw(PositionKeyword::Top),
                lp(px(4.0)),
                kw(PositionKeyword::Left),
                lp(px(6.0)),
            ]),
            Some(pos(
                edge(PositionKeyword::Left, px(6.0)),
                edge(PositionKeyword::Top, px(4.0))
            ))
        );
        assert_eq!(
            ShapePosition::from_components(&[
                kw(PositionKeyword::Left),
                lp(px(4.0)),
                kw(PositionKeyword::Right),
                lp(px(6.0)),
            ]),
            None
        );
    }

    #[test]
    fn position_axis_bases_edge_offsets_and_invalid_axis_keywords() {
        let box_rect_value = box_rect(10.0, 20.0, 200.0, 100.0);
        // 25% 50% → 中心 (10 + 50, 20 + 50) = (60, 70)
        let percent_center = resolve(
            circle(ShapeRadius::Length(px(5.0)), pos(lp(pct(25.0)), lp(pct(50.0)))),
            box_rect_value,
        );
        match &percent_center {
            ResolvedClipShape::Circle { center_x, center_y, .. } => assert_eq!((*center_x, *center_y), (60.0, 70.0)),
            other => panic!("expected circle, got {other:?}"),
        }
        // 四边关键词 + 边偏移：left 10px → 10+10=20；bottom 20% → 20 + 100 - 20 = 100
        let offset_center = resolve(
            circle(ShapeRadius::Length(px(5.0)), pos(edge(PositionKeyword::Left, px(10.0)), edge(PositionKeyword::Bottom, pct(20.0)))),
            box_rect_value,
        );
        match &offset_center {
            ResolvedClipShape::Circle { center_x, center_y, .. } => assert_eq!((*center_x, *center_y), (20.0, 100.0)),
            other => panic!("expected circle, got {other:?}"),
        }
        // 纯关键词：Right → 10 + 200 = 210；Top → 20
        let keyword_center = resolve(
            circle(ShapeRadius::Length(px(5.0)), pos(kw(PositionKeyword::Right), kw(PositionKeyword::Top))),
            box_rect_value,
        );
        match &keyword_center {
            ResolvedClipShape::Circle { center_x, center_y, .. } => assert_eq!((*center_x, *center_y), (210.0, 20.0)),
            other => panic!("expected circle, got {other:?}"),
        }
        // 轴不匹配的关键词/边偏移必须拒绝
        assert!(resolve_clip_shape_for_box(&circle(ShapeRadius::Length(px(5.0)), pos(kw(PositionKeyword::Top), kw(PositionKeyword::Center))), box_rect_value).is_none());
        assert!(resolve_clip_shape_for_box(&circle(ShapeRadius::Length(px(5.0)), pos(kw(PositionKeyword::Center), kw(PositionKeyword::Left))), box_rect_value).is_none());
        assert!(resolve_clip_shape_for_box(&circle(ShapeRadius::Length(px(5.0)), pos(edge(PositionKeyword::Top, px(1.0)), kw(PositionKeyword::Center))), box_rect_value).is_none());
        assert!(resolve_clip_shape_for_box(&circle(ShapeRadius::Length(px(5.0)), pos(kw(PositionKeyword::Center), edge(PositionKeyword::Right, px(1.0)))), box_rect_value).is_none());
        assert_eq!(ShapePosition::default(), ShapePosition::center());
    }

    #[test]
    fn ellipse_negative_or_zero_radii_produce_empty_shape() {
        let box_rect_value = box_rect(0.0, 0.0, 100.0, 100.0);
        let negative = resolve(
            ellipse(ShapeRadius::Length(px(-4.0)), ShapeRadius::Length(pct(-10.0)), ShapePosition::center()),
            box_rect_value,
        );
        match &negative {
            ResolvedClipShape::Ellipse { rx, ry, .. } => assert_eq!((*rx, *ry), (0.0, 0.0)),
            other => panic!("expected ellipse, got {other:?}"),
        }
        assert_eq!(negative.bounds(), None);
        assert!(!negative.contains_point(50.0, 50.0));
        assert!(negative.to_polyline(4).is_empty());
        let keyword_negative = resolve(
            ellipse(
                ShapeRadius::ClosestSide,
                ShapeRadius::ClosestSide,
                pos(lp(px(-20.0)), lp(px(-20.0))),
            ),
            box_rect_value,
        );
        match &keyword_negative {
            ResolvedClipShape::Ellipse { rx, ry, .. } => assert_eq!((*rx, *ry), (0.0, 0.0)),
            other => panic!("expected ellipse, got {other:?}"),
        }
    }

    #[test]
    fn inset_percent_round_percentages_scale_by_global_factor() {
        // 100x50 盒 round 60%：rx = 60（60% of 100），ry = 30（60% of 50）
        // top sum 120 > 100 → f=100/120；left sum 60 > 50 → f=50/60 = 100/120，统一 0.83333 → rx 50, ry 25
        let shape = inset(
            px(0.0),
            px(0.0),
            px(0.0),
            px(0.0),
            Some(BorderRadii { horizontal: ShapeRadii4::all(pct(60.0)), vertical: None }),
        );
        let resolved = resolve(shape, box_rect(0.0, 0.0, 100.0, 50.0));
        match &resolved {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [50.0, 50.0, 50.0, 50.0]);
                assert_eq!(radii.vertical, [25.0, 25.0, 25.0, 25.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
        // 50%：rx=50, ry=25；top sum 100 <= 100，left sum 50 <= 50 → f=1
        let fits = resolve(
            inset(
                px(0.0),
                px(0.0),
                px(0.0),
                px(0.0),
                Some(BorderRadii { horizontal: ShapeRadii4::all(pct(50.0)), vertical: None }),
            ),
            box_rect(0.0, 0.0, 100.0, 50.0),
        );
        match &fits {
            ResolvedClipShape::Inset { round: Some(radii), .. } => {
                assert_eq!(radii.horizontal, [50.0, 50.0, 50.0, 50.0]);
                assert_eq!(radii.vertical, [25.0, 25.0, 25.0, 25.0]);
            }
            other => panic!("expected rounded inset, got {other:?}"),
        }
    }

    #[test]
    fn resolved_shape_bounds_edge_cases() {
        assert_eq!(
            ResolvedClipShape::Inset { rect: box_rect(0.0, 0.0, 0.0, 10.0), round: None }.bounds(),
            None
        );
        assert_eq!(
            ResolvedClipShape::Inset { rect: box_rect(0.0, 0.0, 10.0, -1.0), round: None }.bounds(),
            None
        );
        let degenerate_polygon = ResolvedClipShape::Polygon {
            fill_rule: FillRule::NonZero,
            points: vec![Point::new(50.0, 0.0), Point::new(50.0, 50.0), Point::new(50.0, 100.0)],
        };
        assert_eq!(degenerate_polygon.bounds(), None);
        assert!(!degenerate_polygon.contains_point(49.0, 50.0));
        assert_eq!(
            ResolvedClipShape::Ellipse { center_x: 60.0, center_y: 50.0, rx: 20.0, ry: 10.0 }.bounds(),
            Some(box_rect(40.0, 40.0, 40.0, 20.0))
        );
        assert_eq!(
            ResolvedClipShape::Circle { center_x: 60.0, center_y: 50.0, radius: 0.0 }.bounds(),
            None
        );
        assert_eq!(
            ResolvedClipShape::Ellipse { center_x: 60.0, center_y: 50.0, rx: 0.0, ry: 10.0 }.bounds(),
            None
        );
        let bad_polygon = ResolvedClipShape::Polygon {
            fill_rule: FillRule::NonZero,
            points: vec![Point::new(0.0, 0.0), Point::new(f32::NAN, 0.0), Point::new(0.0, 10.0)],
        };
        assert_eq!(bad_polygon.bounds(), None);
        assert!(!bad_polygon.contains_point(0.0, 0.0));
    }
}
