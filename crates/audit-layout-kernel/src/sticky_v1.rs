// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
//! M423 STICKY-1：`sticky-v1`（默认关闭）加法切片 —— 每帧 sticky 位移表。
//!
//! 布局内核已有 sticky 求解（[`solve_sticky_tree`] / `resolve_sticky_box_details`），
//! 但每次 `relayout` 只用 Header 的单一 `scroll_x/scroll_y` 与 viewport 求一次，
//! 且位移后的 margin box 不构成 JS 侧逐帧 sticky 数学所需的祖先合成位移表。本模块
//! 把同一求解器复用到「按输出行提供的 scroll/viewport 输入」上，并在不重排、不推进
//! 布局输出代次（`relayout_count` / `output_generation` 不变）的前提下产出紧凑位移表：
//!
//! | 导出（`--features sticky-v1`） | 作用 |
//! | --- | --- |
//! | `air_layout_sticky_set_scroll(handle, rows_ptr, row_count)` | 暂存每行 scroll/viewport 覆盖并重算位移表；`row_count == 0` 清空覆盖（回退 Header 值） |
//! | `air_layout_sticky_disp_count(handle)` | 位移表行数（= 最近成功输出的输出行数；无输出为 0） |
//! | `air_layout_sticky_disp_ptr(handle)` | 位移表只读指针（`count * 16` B；空表 null） |
//! | `air_layout_sticky_disp_stride_u32()` | 位移表每行 u32 字数（= 4） |
//!
//! # 位移表行（4 个 little-endian u32 word = 16 B，每输出行一行，行号升序）
//!
//! `[node_row u32, dx f32 bits, dy f32 bits, flags u32]`（偏移见
//! [`STICKY_DISP_OFF_NODE_ROW`] 等）。`node_row` 恒等于行下标（`0..count`）。
//!
//! - `dx` / `dy`：**祖先或自身 sticky 位移的合成总位移**，按前序顺序
//!   `total[i] = own_shift[i] + total[parent[i]]` 计算（与 JS 运行时
//!   `stickyPaintLayoutOf` 的 ancestor-or-self 求和同口径）；非 sticky 且无 sticky
//!   祖先的行为 `0/0`，sticky 祖先的普通后代继承祖先位移。
//! - `flags`：该行**自身**的 `STICKY_FLAG_*` 掩码（[`STICKY_FLAG_IS_STICKY`] /
//!   `SHIFTED_X/Y` / `CLAMPED_*`），由 `solve_sticky_tree` 直接给出；非 sticky 行为 0
//!   （即使其祖先 sticky 使其总位移非零）。
//!
//! # 每行 scroll/viewport 输入（8 个 u32 word = 32 B）
//!
//! `[node_row u32, scroll_x f32, scroll_y f32, view_x f32, view_y f32, view_w f32,
//! view_h f32, flags u32]`（[`STICKY_SCROLL_STRIDE_WORDS`]）。`node_row` 必须等于行
//! 下标且行数必须等于最近成功输出的输出行数；所有 f32 必须有限，`view_w`/`view_h`
//! 必须 `>= 0`，`flags` 保留必须为 0。任一校验失败返回 `INVALID_RECORD`（36）且旧
//! 覆盖/旧位移表保持不变（原子）。
//!
//! # 精度契约（f32 vs f64）
//!
//! 内核求解与位移表全部是 f32（输入几何本身来自布局输出的 f32 列）；JS 运行时
//! `computeStickyDisplacement` oracle 用 f64 计算。两者按 f32 量化对齐：位移表输出
//! 与 f64 oracle 的偏差不超过 `max(1e-3 px, 1e-5 * |expected|)`（典型坐标量级
//! `|d| <= 1e4` 时约 `<= 0.01 px`），远低于像素门容差；kernel 不回传 f64。

#![allow(dead_code)]

use crate::layout::rich_output::{
    finite_sticky_margin_box, solve_sticky_tree, StickyError, StickyOffset, StickyRect,
    StickyTreeInput,
};

/// 位移表每行 u32 word 数（`[node_row, dx, dy, flags]`）。
pub const STICKY_DISP_STRIDE_WORDS: usize = 4;
/// 位移表每行 u32 word 数（`air_layout_sticky_disp_stride_u32` 返回值）。
pub const STICKY_DISP_STRIDE_U32: u32 = STICKY_DISP_STRIDE_WORDS as u32;
/// 位移表每行字节数（16 B）。
pub const STICKY_DISP_STRIDE_BYTES: usize = STICKY_DISP_STRIDE_WORDS * 4;
/// 位移表行内 `node_row` u32 字节偏移。
pub const STICKY_DISP_OFF_NODE_ROW: usize = 0;
/// 位移表行内 `dx` f32 bits 字节偏移。
pub const STICKY_DISP_OFF_DX: usize = 4;
/// 位移表行内 `dy` f32 bits 字节偏移。
pub const STICKY_DISP_OFF_DY: usize = 8;
/// 位移表行内 `flags` u32 字节偏移。
pub const STICKY_DISP_OFF_FLAGS: usize = 12;

/// `air_layout_sticky_set_scroll` 输入每行 u32 word 数。
pub const STICKY_SCROLL_STRIDE_WORDS: u32 = 8;
/// `air_layout_sticky_set_scroll` 输入每行字节数（32 B）。
pub const STICKY_SCROLL_STRIDE_BYTES: usize = STICKY_SCROLL_STRIDE_WORDS as usize * 4;

/// 校验并解码后的单行 scroll/viewport 覆盖输入。
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StickyScrollRow {
    pub scroll_x: f32,
    pub scroll_y: f32,
    pub view_x: f32,
    pub view_y: f32,
    pub view_w: f32,
    pub view_h: f32,
}

/// `decode_sticky_scroll_rows` 的结构化校验错误（映射到 `V2AbiError::InvalidRecord`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StickyScrollError {
    pub what: &'static str,
    pub value: u32,
}

/// 解码并校验 `air_layout_sticky_set_scroll` 的原始 u32 word 流。
///
/// `words.len()` 必须等于 `output_rows * 8`（`output_rows == 0` 时只接受空流）；
/// 每行 `node_row` 必须等于行下标；6 个 f32 必须有限，`view_w`/`view_h` 必须 `>= 0`；
/// 保留 `flags` 必须为 0。
pub fn decode_sticky_scroll_rows(
    words: &[u32],
    output_rows: usize,
) -> Result<Vec<StickyScrollRow>, StickyScrollError> {
    let stride = STICKY_SCROLL_STRIDE_WORDS as usize;
    if words.len() % stride != 0 {
        return Err(StickyScrollError {
            what: "sticky_scroll.words",
            value: words.len() as u32,
        });
    }
    let row_count = words.len() / stride;
    if row_count != output_rows {
        return Err(StickyScrollError {
            what: "sticky_scroll.row_count",
            value: row_count as u32,
        });
    }
    let mut rows = Vec::with_capacity(row_count);
    for (index, row) in words.chunks_exact(stride).enumerate() {
        let node_row = row[0];
        if node_row as usize != index {
            return Err(StickyScrollError {
                what: "sticky_scroll.node_row",
                value: node_row,
            });
        }
        let scroll_x = f32::from_bits(row[1]);
        let scroll_y = f32::from_bits(row[2]);
        let view_x = f32::from_bits(row[3]);
        let view_y = f32::from_bits(row[4]);
        let view_w = f32::from_bits(row[5]);
        let view_h = f32::from_bits(row[6]);
        let flags = row[7];
        if !scroll_x.is_finite() {
            return Err(StickyScrollError {
                what: "sticky_scroll.scroll_x",
                value: row[1],
            });
        }
        if !scroll_y.is_finite() {
            return Err(StickyScrollError {
                what: "sticky_scroll.scroll_y",
                value: row[2],
            });
        }
        if !view_x.is_finite() {
            return Err(StickyScrollError {
                what: "sticky_scroll.view_x",
                value: row[3],
            });
        }
        if !view_y.is_finite() {
            return Err(StickyScrollError {
                what: "sticky_scroll.view_y",
                value: row[4],
            });
        }
        if !view_w.is_finite() || view_w < 0.0 {
            return Err(StickyScrollError {
                what: "sticky_scroll.view_w",
                value: row[5],
            });
        }
        if !view_h.is_finite() || view_h < 0.0 {
            return Err(StickyScrollError {
                what: "sticky_scroll.view_h",
                value: row[6],
            });
        }
        if flags != 0 {
            return Err(StickyScrollError {
                what: "sticky_scroll.flags",
                value: flags,
            });
        }
        rows.push(StickyScrollRow {
            scroll_x,
            scroll_y,
            view_x,
            view_y,
            view_w,
            view_h,
        });
    }
    Ok(rows)
}

/// 用既有 [`solve_sticky_tree`] 求位移表：`inputs` 为最近一次 relayout 保留的
/// 前序 sticky 输入（含 Header scroll/viewport 默认值），`preorder_rows[pre_idx]`
/// 为前序下标到输出行号的映射。`overrides` 为 `Some` 时按输出行覆盖每行的
/// `scroll_offset` / `scrollport`；`None` 时直接使用保留的 Header 值。
///
/// 输出恒为 `output_rows * 4` 个 u32 word（每个输出行一行，行号升序），任何失败
/// 都不写部分结果（返回 `Err` 由调用方保留旧表）。`inputs` 为空（布局无 sticky
/// 节点）时输出全零行表。
pub fn solve_displacement_words(
    inputs: &[StickyTreeInput],
    preorder_rows: &[u32],
    output_rows: usize,
    overrides: Option<&[StickyScrollRow]>,
) -> Result<Vec<u32>, StickyError> {
    let mut words = vec![0u32; output_rows.saturating_mul(STICKY_DISP_STRIDE_WORDS)];
    for (row, chunk) in words.chunks_exact_mut(STICKY_DISP_STRIDE_WORDS).enumerate() {
        chunk[STICKY_DISP_OFF_NODE_ROW / 4] = row as u32;
    }
    if inputs.is_empty() || output_rows == 0 {
        return Ok(words);
    }

    let mut rows = inputs.to_vec();
    if let Some(overrides) = overrides {
        for (pre_idx, input) in rows.iter_mut().enumerate() {
            let out_row = preorder_rows.get(pre_idx).copied().unwrap_or(0) as usize;
            if let Some(override_row) = overrides.get(out_row) {
                input.scroll_offset = StickyOffset::new(override_row.scroll_x, override_row.scroll_y);
                input.scrollport = StickyRect::new(
                    override_row.view_x,
                    override_row.view_y,
                    override_row.view_w,
                    override_row.view_h,
                );
            }
        }
    }

    let solution = solve_sticky_tree(&rows)?;
    let pre_len = rows.len();
    let mut own_dx = vec![0.0f32; pre_len];
    let mut own_dy = vec![0.0f32; pre_len];
    let mut own_flags = vec![0u32; pre_len];
    for sticky_row in &solution.sticky_rows {
        let pre_idx = sticky_row.node_index as usize;
        if pre_idx >= pre_len {
            continue;
        }
        let pre_margin = finite_sticky_margin_box(rows[pre_idx].border_box, rows[pre_idx].margins);
        let mut dx = sticky_row.margin_box.x - pre_margin.x;
        let mut dy = sticky_row.margin_box.y - pre_margin.y;
        if !dx.is_finite() {
            dx = 0.0;
        }
        if !dy.is_finite() {
            dy = 0.0;
        }
        own_dx[pre_idx] = if dx == 0.0 { 0.0 } else { dx };
        own_dy[pre_idx] = if dy == 0.0 { 0.0 } else { dy };
        own_flags[pre_idx] = sticky_row.flags;
    }

    // Preorder guarantees parent_index < i, so the ancestor-or-self sum is a
    // single forward pass: total[i] = own[i] + total[parent[i]].
    let mut total_dx = vec![0.0f32; pre_len];
    let mut total_dy = vec![0.0f32; pre_len];
    for i in 0..pre_len {
        let (parent_dx, parent_dy) = match rows[i].parent_index {
            Some(parent) if parent < i => (total_dx[parent], total_dy[parent]),
            _ => (0.0, 0.0),
        };
        let mut dx = own_dx[i] + parent_dx;
        let mut dy = own_dy[i] + parent_dy;
        if !dx.is_finite() {
            dx = 0.0;
        }
        if !dy.is_finite() {
            dy = 0.0;
        }
        total_dx[i] = if dx == 0.0 { 0.0 } else { dx };
        total_dy[i] = if dy == 0.0 { 0.0 } else { dy };
        let out_row = preorder_rows.get(i).copied().unwrap_or(i as u32) as usize;
        if out_row < output_rows {
            let base = out_row * STICKY_DISP_STRIDE_WORDS;
            words[base + STICKY_DISP_OFF_NODE_ROW / 4] = out_row as u32;
            words[base + STICKY_DISP_OFF_DX / 4] = total_dx[i].to_bits();
            words[base + STICKY_DISP_OFF_DY / 4] = total_dy[i].to_bits();
            words[base + STICKY_DISP_OFF_FLAGS / 4] = own_flags[i];
        }
    }
    Ok(words)
}

/// 会话内 `sticky-v1` 位移表状态：保留最近一次成功 relayout 的 sticky 输入
/// （前序顺序）与输出行映射，以及按输出行覆盖的 scroll/viewport 与打包位移表。
#[derive(Clone, Debug, Default)]
pub(crate) struct StickyDisplacementState {
    pub(crate) inputs: Vec<StickyTreeInput>,
    pub(crate) preorder_rows: Vec<u32>,
    pub(crate) output_rows: usize,
    pub(crate) overrides: Vec<StickyScrollRow>,
    pub(crate) disp_words: Vec<u32>,
}

impl StickyDisplacementState {
    /// 清空全部状态（无输出 / 输出被 `clear_output_state` 丢弃）。
    pub(crate) fn clear(&mut self) {
        self.inputs.clear();
        self.preorder_rows.clear();
        self.output_rows = 0;
        self.overrides.clear();
        self.disp_words.clear();
    }

    /// 仅失效位移表与逐行覆盖（保留最近 relayout 的 sticky 输入快照，供同输出
    /// 复用的 relayout 重新求解；`set_tree` / `apply_delta` 等丢弃输出的路径走
    /// [`Self::clear`]）。
    pub(crate) fn invalidate_displacements(&mut self) {
        self.overrides.clear();
        self.disp_words.clear();
    }

    /// 以最近一次成功 relayout 的 sticky 输入重置状态，清空逐行覆盖，并按
    /// Header scroll/viewport（保留在 `inputs` 内）求初始位移表。失败不改状态。
    pub(crate) fn reset_from_relayout(
        &mut self,
        inputs: Vec<StickyTreeInput>,
        preorder_rows: Vec<u32>,
        output_rows: usize,
    ) -> Result<(), StickyError> {
        let disp_words = solve_displacement_words(&inputs, &preorder_rows, output_rows, None)?;
        self.inputs = inputs;
        self.preorder_rows = preorder_rows;
        self.output_rows = output_rows;
        self.overrides.clear();
        self.disp_words = disp_words;
        Ok(())
    }

    /// 清空逐行覆盖并按 Header 值重算位移表（`row_count == 0` 语义）。
    pub(crate) fn clear_overrides_and_solve(&mut self) -> Result<(), StickyError> {
        let disp_words =
            solve_displacement_words(&self.inputs, &self.preorder_rows, self.output_rows, None)?;
        self.overrides.clear();
        self.disp_words = disp_words;
        Ok(())
    }

    /// 以校验过的逐行覆盖重算位移表（原子：失败保留旧覆盖与旧表）。
    /// 调用方保证 `overrides.len() == self.output_rows`。
    pub(crate) fn set_overrides_and_solve(
        &mut self,
        overrides: Vec<StickyScrollRow>,
    ) -> Result<(), StickyError> {
        let disp_words = solve_displacement_words(
            &self.inputs,
            &self.preorder_rows,
            self.output_rows,
            Some(&overrides),
        )?;
        self.overrides = overrides;
        self.disp_words = disp_words;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::rich_output::{
        StickyEdges, StickyInsets, STICKY_FLAG_CLAMPED_BOTTOM, STICKY_FLAG_IS_STICKY,
        STICKY_FLAG_SHIFTED_Y,
    };

    fn rect(x: f32, y: f32, w: f32, h: f32) -> StickyRect {
        StickyRect::new(x, y, w, h)
    }

    fn sticky_row(
        parent: Option<usize>,
        border: StickyRect,
        cb: StickyRect,
        view: StickyRect,
        scroll: (f32, f32),
        top: Option<f32>,
    ) -> StickyTreeInput {
        StickyTreeInput {
            parent_index: parent,
            border_box: border,
            margins: StickyEdges::default(),
            containing_block: cb,
            scrollport: view,
            scroll_offset: StickyOffset::new(scroll.0, scroll.1),
            is_sticky: true,
            insets: StickyInsets {
                top,
                right: None,
                bottom: None,
                left: None,
            },
        }
    }

    fn plain_row(parent: Option<usize>, border: StickyRect) -> StickyTreeInput {
        StickyTreeInput::non_sticky(parent, border)
    }

    fn read_f32(words: &[u32], row: usize, offset_words: usize) -> f32 {
        f32::from_bits(words[row * STICKY_DISP_STRIDE_WORDS + offset_words])
    }

    #[test]
    fn stride_constants_match_row_layout() {
        assert_eq!(STICKY_DISP_STRIDE_U32, 4);
        assert_eq!(STICKY_DISP_STRIDE_BYTES, 16);
        assert_eq!(STICKY_DISP_OFF_NODE_ROW, 0);
        assert_eq!(STICKY_DISP_OFF_DX, 4);
        assert_eq!(STICKY_DISP_OFF_DY, 8);
        assert_eq!(STICKY_DISP_OFF_FLAGS, 12);
        assert_eq!(STICKY_SCROLL_STRIDE_WORDS, 8);
        assert_eq!(STICKY_SCROLL_STRIDE_BYTES, 32);
    }

    #[test]
    fn no_sticky_inputs_yield_zero_rows_with_node_row_indices() {
        let words = solve_displacement_words(&[], &[], 3, None).expect("empty solve");
        assert_eq!(words.len(), 3 * 4);
        for row in 0..3 {
            assert_eq!(words[row * 4], row as u32);
            assert_eq!(read_f32(&words, row, 1), 0.0);
            assert_eq!(read_f32(&words, row, 2), 0.0);
            assert_eq!(words[row * 4 + 3], 0);
        }
    }

    #[test]
    fn lead_stick_matches_existing_sticky_solver() {
        // root 300x100, sticky child 100x30 with top:10, viewport 300x200, scroll_y=20.
        let inputs = vec![
            plain_row(None, rect(0.0, 0.0, 300.0, 100.0)),
            sticky_row(
                Some(0),
                rect(0.0, 0.0, 100.0, 30.0),
                rect(0.0, 0.0, 300.0, 100.0),
                rect(0.0, 0.0, 300.0, 200.0),
                (0.0, 20.0),
                Some(10.0),
            ),
        ];
        let words = solve_displacement_words(&inputs, &[0, 1], 2, None).expect("solve");
        assert_eq!(words[0..4], [0, 0, 0, 0]);
        assert_eq!(words[4], 1);
        assert_eq!(read_f32(&words, 1, 1), 0.0);
        assert_eq!(read_f32(&words, 1, 2), 30.0, "sticky_start 20+10 - static 0");
        assert_eq!(
            words[7],
            STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y
        );
    }

    #[test]
    fn per_row_override_changes_displacement_without_touching_inputs() {
        let inputs = vec![
            plain_row(None, rect(0.0, 0.0, 300.0, 100.0)),
            sticky_row(
                Some(0),
                rect(0.0, 0.0, 100.0, 30.0),
                rect(0.0, 0.0, 300.0, 100.0),
                rect(0.0, 0.0, 300.0, 200.0),
                (0.0, 20.0),
                Some(10.0),
            ),
        ];
        let overrides = vec![
            StickyScrollRow::default(),
            StickyScrollRow {
                scroll_x: 0.0,
                scroll_y: 0.0,
                view_x: 0.0,
                view_y: 0.0,
                view_w: 300.0,
                view_h: 200.0,
            },
        ];
        let words = solve_displacement_words(&inputs, &[0, 1], 2, Some(&overrides)).expect("solve");
        // scroll 0 with top:10: sticky_start 10 - static 0 -> own shift 10.
        assert_eq!(read_f32(&words, 1, 2), 10.0, "scroll 0 -> top:10 stick line");
        assert_eq!(words[7], STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
    }

    #[test]
    fn nested_sticky_composes_ancestor_or_self_displacement_and_clamp_flags() {
        // root(0) -> sticky parent(1, top:0, y=100 h=30) -> [plain child(2), sticky child(3, top:0, y=110 h=20)]
        // viewport 300x200, scroll_y=200.
        let view = rect(0.0, 0.0, 300.0, 200.0);
        let inputs = vec![
            plain_row(None, rect(0.0, 0.0, 300.0, 300.0)),
            sticky_row(
                Some(0),
                rect(0.0, 100.0, 300.0, 30.0),
                rect(0.0, 0.0, 300.0, 300.0),
                view,
                (0.0, 200.0),
                Some(0.0),
            ),
            plain_row(Some(1), rect(0.0, 100.0, 100.0, 10.0)),
            sticky_row(
                Some(1),
                rect(0.0, 110.0, 100.0, 20.0),
                rect(0.0, 100.0, 300.0, 60.0),
                view,
                (0.0, 200.0),
                Some(0.0),
            ),
        ];
        let words = solve_displacement_words(&inputs, &[0, 1, 2, 3], 4, None).expect("solve");
        // Row 1: own shift 100 (viewport_start 200 - static 100), CB clamp 0..300-30=270 -> 100.
        assert_eq!(read_f32(&words, 1, 2), 100.0);
        assert_eq!(words[1 * 4 + 3], STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        // Row 2: plain descendant inherits sticky parent's total, flags 0.
        assert_eq!(read_f32(&words, 2, 2), 100.0);
        assert_eq!(words[2 * 4 + 3], 0);
        // Row 3: own shift clamped by parent CB (100..160): static 110 wants 90,
        // max forward = 160 - (110 + 20) = 30 -> own shift 30 (CLAMPED_BOTTOM);
        // total = 30 + parent 100 = 130.
        assert_eq!(read_f32(&words, 3, 2), 130.0);
        assert_eq!(
            words[3 * 4 + 3],
            STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y | STICKY_FLAG_CLAMPED_BOTTOM
        );
    }

    #[test]
    fn preorder_rows_mapping_writes_displacements_to_output_rows() {
        // Same two-row scene but output rows swapped (preorder [1, 0]).
        let inputs = vec![
            plain_row(None, rect(0.0, 0.0, 300.0, 100.0)),
            sticky_row(
                Some(0),
                rect(0.0, 0.0, 100.0, 30.0),
                rect(0.0, 0.0, 300.0, 100.0),
                rect(0.0, 0.0, 300.0, 200.0),
                (0.0, 20.0),
                Some(10.0),
            ),
        ];
        let words = solve_displacement_words(&inputs, &[1, 0], 2, None).expect("solve");
        assert_eq!(words[0], 0, "output row 0 = preorder node 1");
        assert_eq!(words[4], 1, "output row 1 = preorder node 0");
        assert_eq!(read_f32(&words, 0, 2), 30.0);
        assert_eq!(words[3], STICKY_FLAG_IS_STICKY | STICKY_FLAG_SHIFTED_Y);
        assert_eq!(read_f32(&words, 1, 2), 0.0);
        assert_eq!(words[7], 0);
    }

    #[test]
    fn decode_scroll_rows_rejects_malformed_rows() {
        let valid = [
            0u32,
            0.0f32.to_bits(),
            10.0f32.to_bits(),
            0.0f32.to_bits(),
            0.0f32.to_bits(),
            300.0f32.to_bits(),
            200.0f32.to_bits(),
            0u32,
        ];
        let rows = decode_sticky_scroll_rows(&valid, 1).expect("valid row");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].scroll_y, 10.0);
        assert_eq!(rows[0].view_w, 300.0);

        // Word count not a multiple of 8.
        let err = decode_sticky_scroll_rows(&valid[..7], 0).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.words");
        // Row count mismatch.
        let err = decode_sticky_scroll_rows(&valid, 2).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.row_count");
        // node_row must equal index.
        let mut bad = valid;
        bad[0] = 3;
        let err = decode_sticky_scroll_rows(&bad, 1).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.node_row");
        // Non-finite scroll.
        let mut bad = valid;
        bad[1] = f32::NAN.to_bits();
        let err = decode_sticky_scroll_rows(&bad, 1).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.scroll_x");
        let mut bad = valid;
        bad[2] = f32::INFINITY.to_bits();
        let err = decode_sticky_scroll_rows(&bad, 1).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.scroll_y");
        // Non-finite / negative viewport.
        let mut bad = valid;
        bad[5] = (-1.0f32).to_bits();
        let err = decode_sticky_scroll_rows(&bad, 1).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.view_w");
        let mut bad = valid;
        bad[6] = f32::NAN.to_bits();
        let err = decode_sticky_scroll_rows(&bad, 1).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.view_h");
        // Reserved flags must be zero.
        let mut bad = valid;
        bad[7] = 1;
        let err = decode_sticky_scroll_rows(&bad, 1).unwrap_err();
        assert_eq!(err.what, "sticky_scroll.flags");
        // Empty words + zero output rows is valid.
        assert_eq!(decode_sticky_scroll_rows(&[], 0).expect("empty"), Vec::new());
    }

    #[test]
    fn state_reset_clear_and_override_are_atomic() {
        let inputs = vec![
            plain_row(None, rect(0.0, 0.0, 300.0, 100.0)),
            sticky_row(
                Some(0),
                rect(0.0, 0.0, 100.0, 30.0),
                rect(0.0, 0.0, 300.0, 100.0),
                rect(0.0, 0.0, 300.0, 200.0),
                (0.0, 20.0),
                Some(10.0),
            ),
        ];
        let mut state = StickyDisplacementState::default();
        state
            .reset_from_relayout(inputs, vec![0, 1], 2)
            .expect("reset");
        assert_eq!(read_f32(&state.disp_words, 1, 2), 30.0);

        let overrides = vec![
            StickyScrollRow::default(),
            StickyScrollRow {
                scroll_x: 0.0,
                scroll_y: 0.0,
                view_x: 0.0,
                view_y: 0.0,
                view_w: 300.0,
                view_h: 200.0,
            },
        ];
        state.set_overrides_and_solve(overrides.clone()).expect("override");
        assert_eq!(read_f32(&state.disp_words, 1, 2), 10.0, "scroll 0 -> top:10 stick line");
        assert_eq!(state.overrides, overrides);

        state.clear_overrides_and_solve().expect("clear overrides");
        assert!(state.overrides.is_empty());
        assert_eq!(read_f32(&state.disp_words, 1, 2), 30.0, "header scroll restored");

        state.clear();
        assert_eq!(state.output_rows, 0);
        assert!(state.disp_words.is_empty());
        assert!(state.inputs.is_empty());
    }
}
