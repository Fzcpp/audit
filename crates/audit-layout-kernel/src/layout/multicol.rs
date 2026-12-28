// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;

use super::grid::split_top;

/// M1230: 列数硬上限。column-count 来自样式字符串，未封顶的百万级列数会让
/// 列宽公式与平衡装箱被病态样式拖死；1024 远超真实排版的列数。
const MAX_MULTICOL_COLUMNS: usize = 1024;

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {


    /// 多列参数：列数/列宽由 column-count 与 column-width（或 columns 简写）按 CSS 公式合成；
    /// 任一未定则取另一者；都未定返回 None（不是多列容器）。
    pub(super) fn multicol_params(&self, index: usize, cw: f32, font_size: f32) -> Option<(usize, f32, f32)> {
        // M1230: 越界索引不得穿透到 style_of/raw 的 style 下标；
// 非有限 cw 在下面由 width/gap 公式拒绝前先挡，避免 floor 除法毒化。
        if index >= self.out.len() || !cw.is_finite() || cw < 0.0 {
            return None;
        }
        let mut count: Option<usize> = None;
        let mut width: Option<f32> = None;
        if let Ok(n) = style::trim_ws(self.raw(index, "columnCount")).parse::<usize>() {
            if n > 0 { count = Some(n.min(MAX_MULTICOL_COLUMNS)); }
        }
        // M1230: column-width 必须有限正值；NaN（比较恒 false 已挡）与 +Inf
        // （w > 0.0 为 true）不能进入 (cw + gap) / (w + gap) 让列数塌成 1..0。
        if let Some(w) = self.length_key(index, "columnWidth", cw, font_size) {
            if w.is_finite() && w > 0.0 { width = Some(w); }
        }
        if count.is_none() && width.is_none() {
            for token in split_top(&self.raw(index, "columns")) {
                if let Ok(n) = token.parse::<usize>() {
                    if n > 0 && count.is_none() { count = Some(n.min(MAX_MULTICOL_COLUMNS)); }
                } else if width.is_none() {
                    width = style::resolved(&token, cw, font_size, self.ch_width(index))
                        .filter(|w| w.is_finite() && *w > 0.0);
                }
            }
        }
        if count.is_none() && width.is_none() {
            return None;
        }
        let gap_raw = self.raw(index, "columnGap");
        // M1230: gap 必须有限且非负（CSS gap 为非负长度，负值在 Chrome 里
        // 被当作无效声明）。原代码直接采用负 gap：cw + gap 可为 0/负，
        // by_width 塌成 1 而 (n-1) 乘负值反把 col_w 撑过容器宽。
        let gap = if gap_raw.is_empty() || gap_raw == "normal" {
            font_size
        } else {
            self.length_key(index, "columnGap", cw, font_size).unwrap_or(font_size)
        };
        let gap = if gap.is_finite() && gap >= 0.0 { gap } else { font_size };
        let gap = if gap.is_finite() { gap.max(0.0) } else { 0.0 };
        let by_width = width.map(|w| {
            // M1230: w + gap > 0 by construction (both finite, width > 0,
            // gap >= 0), so the division cannot yield Inf/NaN; the floor
            // cast saturates at usize::MAX for absurd ratios, and the
            // column cap below bounds the result either way.
            (((cw + gap) / (w + gap)).floor() as usize).max(1).min(MAX_MULTICOL_COLUMNS)
        });
        let n = match (count, by_width) {
            (Some(c), Some(b)) => c.min(b),
            (Some(c), None) => c,
            (None, Some(b)) => b,
            (None, None) => 1,
        };
        if n <= 1 {
            return None;
        }
        // M1230: cw 必须有限非负；NaN cw 让 col_w 的 max(0.0) 恒 NaN 并在
        // inline_fill 里逐行毒化，这里在参数合成点直接拒绝。
        if !cw.is_finite() || cw < 0.0 {
            return None;
        }
        let col_w = ((cw - gap * ((n - 1) as f32)) / (n as f32)).max(0.0);
        Some((n, col_w, gap))
    }


    /// 多列布局（v1）：先按列宽排一遍探针，再按「行（行内）/ 直接子盒（块）」为单位
    /// 平衡装箱到各列并整棵平移子树。块跨盒（column-span）与浮动不做特殊处理（按普通单位落位）。
    #[inline(never)]
    pub(super) fn multicol_layout(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cw: f32,
        ch: f32,
        font_size: f32,
        base: Option<[f32; 4]>,
    ) -> (f32, f32) {
        // M1230: index 越界不得穿透到 has_inline_content/kids_of 下标。
        if index >= self.out.len() {
            return (0.0, 0.0);
        }
        let (count, col_w, gap) = match self.multicol_params(index, cw, font_size) {
            Some(params) => params,
            None => return (0.0, 0.0),
        };
        let inline_content = self.has_inline_content(index);
        let (probe_h, escaped) = if inline_content {
            (self.inline_fill(index, cx, cy, col_w, ch, font_size, base, false, &[]), 0.0)
        } else {
            self.block_fill(index, cx, cy, col_w, ch, font_size, base, &[])
        };
        // M1230: probe 高必须有限正值才可平衡装箱；NaN 比较恒 false 会放行
        // 进二分（mid 恒 NaN → fits(mid) 恒 1 → hi.max(total/count) 恒 NaN），
        // 无穷大同理把 target 与 used_h 一路毒成 Inf。非有限探针高按 0 高
        // 返回（容器塌缩），不把毒值写回上层盒高。
        if !probe_h.is_finite() {
            return (0.0, escaped);
        }
        if probe_h <= 0.0 {
            return (probe_h, escaped);
        }
        struct Unit {
            top: f32,
            height: f32,
            // 不含 margin-bottom 的盒高：列断点处底 margin 被截断（Chrome 多列碎片化语义），
            // 「装得下吗」看盒高，列内位移仍按含 margin 的外高累计。
            box_h: f32,
            kid: Option<usize>,
        }
        let mut units: Vec<Unit> = Vec::new();
        if inline_content {
            if let Some(lines) = self.lines_of.get(index).cloned() {
                // 行顶按基线间距累计（首行高 = 行距，而非到首个中点的距离——首行基线偏移
                // 不等于半行距时中点法会高估首行、污染平衡目标）。
                let base0 = lines.first().map(|l| l.baseline).unwrap_or(cy);
                let mut top = 0.0f32;
                for (i, _line) in lines.iter().enumerate() {
                    let bottom = if i + 1 < lines.len() {
                        // M1230: 下一行基线若非有限，max(top) 仍为 NaN 并
                        // 经 h/used 毒化平衡；非有限基线按当前 top 处理。
                        let next_bottom = lines[i + 1].baseline - base0;
                        if next_bottom.is_finite() { next_bottom.max(top) } else { top }
                    } else {
                        probe_h
                    };
                    let h = (bottom - top).max(0.0);
                    units.push(Unit { top, height: h, box_h: h, kid: None });
                    top = bottom;
                }
            }
        } else {
            for kid in self.kids_of(index).iter().copied() {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let kid_style = self.style_of(kid);
                let kid_font = self.font_size_of(kid, font_size);
                let margin = self.margin_edges(kid, &kid_style, col_w, kid_font);
                if let Some(entry) = self.out.get(kid).and_then(|slot| slot.as_ref()) {
                    // M1230: margin 边值必须有限。畸形样式（如 marginTop:1e999px /
                    // NaN 继承）若进入 margin.vertical()/top，box_h 与
                    // height 被毒成 NaN/Inf；交给下方单位净化按 0 处理，
                    // 而不是让整列平衡失效。
                    let top = if margin.top.is_finite() { margin.top } else { 0.0 };
                    let vertical = if margin.vertical().is_finite() { margin.vertical() } else { top };
                    units.push(Unit {
                        top: entry.rect[1] - top - cy,
                        height: entry.rect[3] + vertical,
                        box_h: entry.rect[3] + top,
                        kid: Some(kid),
                    });
                }
            }
        }
        if units.len() < 2 {
            return (probe_h, escaped);
        }
        // M1230: 单位高必须有限非负。box_h = rect[3] + margin.top，畸形
        // margin（负 padding/top 的 resolve 结果）可把它变负：负高让
        // fits 的 used 永不越过 limit 把所有单位塞进一列；NaN 高让二分
        // 恒命中 fits<=count 收敛出错值、target 变 NaN 并写回容器高。
        // 单个畸形单位按 0 高处理，其余单位仍正常平衡。
        for u in &mut units {
            if !(u.height.is_finite() && u.height >= 0.0) { u.height = 0.0; }
            if !(u.box_h.is_finite() && u.box_h >= 0.0) { u.box_h = 0.0; }
        }
        let total: f32 = units.iter().map(|u| u.height).sum();
        let max_box: f32 = units.iter().map(|u| u.box_h).fold(0.0f32, f32::max);
        let fits = |limit: f32, units: &[Unit]| -> usize {
            let mut cols = 1usize;
            let mut used = 0.0f32;
            for u in units {
                if used > 0.0 && used + u.box_h > limit {
                    cols += 1;
                    used = 0.0;
                }
                used += u.height;
            }
            cols
        };
        let style_value = self.style_of(index);
        let fill_mode = style_value.keyword("columnFill", "balance");
        let fixed_h = fill_mode == "height" && ch > 0.0;
        let target = if fixed_h {
            // M1230: fill:height 的 ch 来自外部固定高，本身可能非有限；
            // 非有限 ch 直接作 fixed_h 的 target 会毒化 used_h。
            if ch.is_finite() { ch } else { probe_h }
        } else {
            let mut lo = max_box;
            let mut hi = total.max(lo);
            for _ in 0..40 {
                let mid = (lo + hi) / 2.0;
                if fits(mid, &units) <= count { hi = mid; } else { lo = mid; }
            }
            // Chrome 平衡量不是最小可行高：以 总高/列数 为起点，不足再长大（容器高即此值，
            // 哪怕最后一列底部提前结束）。与最小可行取大者，两边情形都覆盖。
            hi.max(total / (count as f32)).max(max_box)
        };
        let mut shifts: Vec<(f32, f32)> = Vec::with_capacity(units.len());
        let mut col = 0usize;
        let mut used_in_col = 0.0f32;
        let mut last_bottom = 0.0f32;
        for u in &units {
            if used_in_col > 0.0 && used_in_col + u.box_h > target && col + 1 < count {
                col += 1;
                used_in_col = 0.0;
            }
            shifts.push((col as f32 * (col_w + gap), used_in_col - u.top));
            last_bottom = last_bottom.max(used_in_col + u.box_h);
            used_in_col += u.height;
        }
        // 平移：先收集各子树节点表（块路径整棵、行内路径按行带归属），再统一改 out[]（借用分开）。
        let shift_subtree = |engine: &mut Self, root: usize, dx: f32, dy: f32| {
            // M1230: 与 positioning::shift_subtree 同口径的闭包副本：
            // 非有限位移拒绝、children 环/共享去重、越界索引跳过。
            if !dx.is_finite() || !dy.is_finite() {
                return;
            }
            let mut stack = vec![root];
            let mut members: Vec<usize> = Vec::new();
            let mut seen: std::collections::HashSet<usize> = std::collections::HashSet::new();
            while let Some(node) = stack.pop() {
                if node >= engine.out.len() || !seen.insert(node) {
                    continue;
                }
                members.push(node);
                for kid in engine.kids_of(node).iter().copied() {
                    stack.push(kid);
                }
            }
            for node in members {
                engine.mark_touched(node);
                if let Some(entry) = engine.out[node].as_mut() {
                    entry.rect[0] += dx;
                    entry.rect[1] += dy;
                    entry.content[0] += dx;
                    entry.content[1] += dy;
                    for line in entry.lines.iter_mut() {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
                if let Some(lines) = engine.lines_of.get_mut(node) {
                    for line in lines.iter_mut() {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
            }
        };
        if inline_content {
            if let Some(lines) = self.lines_of.get_mut(index) {
                for (i, line) in lines.iter_mut().enumerate() {
                    if let Some(&(dx, dy)) = shifts.get(i) {
                        line.x += dx;
                        line.baseline += dy;
                    }
                }
            }
            for kid in self.kids_of(index).iter().copied() {
                if self.is_display_none(kid) || self.is_out_of_flow(kid) {
                    continue;
                }
                let rect_y = match self.out.get(kid).and_then(|slot| slot.as_ref()) {
                    Some(entry) => entry.rect[1] - cy,
                    None => continue,
                };
                let mut found: Option<(f32, f32)> = None;
                for (ui, unit) in units.iter().enumerate() {
                    if rect_y >= unit.top && rect_y < unit.top + unit.height {
                        found = Some(shifts[ui]);
                        break;
                    }
                }
                if let Some((dx, dy)) = found.or_else(|| shifts.last().copied()) {
                    // M1230: shifts 按 used/col 递增计算，正常路径恒有限；
                    // 但 kid 的 rect_y 本身非有限时 found 必为 None 并回退到
                    // 最后一格位移——把一个远处格的位移套到毒盒上只会再
                    // 污染其子树。非有限 rect_y 的 kid 跳过平移。
                    if rect_y.is_finite() {
                        shift_subtree(self, kid, dx, dy);
                    }
                }
            }
        } else {
            for (unit, &(dx, dy)) in units.iter().zip(shifts.iter()) {
                if let Some(kid) = unit.kid {
                    shift_subtree(self, kid, dx, dy);
                }
            }
        }
        // 平衡模式容器高 = 列高（可大于最后一列的实际底部）；fill:height 用实际底部。
        let used_h = if fixed_h { last_bottom } else { target.max(last_bottom) };
        (used_h, escaped)
    }
}

#[cfg(test)]
mod audit_inv_tests {
    use super::*;
    use crate::layout::CompiledStyle;
    use serde_json::json;

    #[derive(Clone, Copy)]
    struct FakeSource<'a> {
        children: &'a [Vec<usize>],
        live: &'a [usize],
        roots: &'a [usize],
        slot_count: usize,
    }

    impl<'a> LayoutSource<'a> for FakeSource<'a> {
        fn slot_count(&self) -> usize { self.slot_count }
        fn live_slots(&self) -> &'a [usize] { self.live }
        fn roots(&self) -> &'a [usize] { self.roots }
        fn children(&self, index: usize) -> &'a [usize] {
            self.children.get(index).map(|v| v.as_slice()).unwrap_or(&[])
        }
        fn parent(&self, _index: usize) -> Option<usize> { None }
        fn lookup_path(&self, _path: &str) -> Option<usize> { None }
        fn style_index(&self, index: usize) -> usize { index }
        fn first_line_style_index(&self, _index: usize) -> Option<usize> { None }
        fn first_line_font_metrics(&self, _index: usize) -> Option<&'a FontMetrics> { None }
        fn text(&self, _index: usize) -> &'a str { "" }
        fn tag(&self, _index: usize) -> &'a str { "div" }
        fn tag_flags(&self, _index: usize) -> u8 { 0 }
        fn intrinsic(&self, _index: usize) -> Option<[f32; 2]> { None }
        fn col_span(&self, _index: usize) -> usize { 1 }
        fn row_span(&self, _index: usize) -> usize { 1 }
        fn transform_containing_block(&self, _index: usize) -> bool { false }
        fn text_metrics(&self, _index: usize) -> Option<&'a TextMetrics> { None }
        fn font_metrics(&self, _index: usize) -> Option<&'a FontMetrics> { None }
        fn inline(&self, _index: usize) -> Option<&'a Vec<InlineEntry>> { None }
    }

    fn test_engine<'a>(source: FakeSource<'a>, styles: &'a [CompiledStyle]) -> Engine<'a, FakeSource<'a>> {
        let n = source.slot_count;
        Engine {
            nodes: source,
            styles,
            padding_boxes: vec![None; n],
            effective_fonts: vec![None; n],
            out: vec![None; n],
            lines_of: LinesOf {
                map: FxHashMap::default(),
                slots: vec![None; n],
                touched: Vec::new(),
                count: 0,
            },
            grid_parents: Vec::new(),
            subgrid_origins: FxHashMap::default(),
            out_of_flow_cache: FxHashMap::default(),
            out_of_flow_cache_fast: vec![0u8; n],
            cache_store_stack: Vec::new(),
            template_preorder_scratch: Vec::new(),
            min_content_width_cache: std::cell::RefCell::new(WidthCache::default()),
            intrinsic_width_cache: std::cell::RefCell::new(WidthCache::default()),
            measure_depth: 0,
            measure_abs_skip: false,
            cache: None,
            padding_touched: Vec::new(),
            out_touched: Vec::new(),
            oof_touched: Vec::new(),
            width_dirty_epochs: vec![0; n],
            viewport_w: 800.0,
            viewport_h: 600.0,
            root_font_size: 16.0,
        }
    }

    fn engine_with(style: serde_json::Value) -> (Engine<'static, FakeSource<'static>>, Vec<CompiledStyle>) {
        // Leak tiny fixtures: FakeSource borrows with 'a; tests are short-lived.
        let children: &'static [Vec<usize>] = Box::leak(Box::new(vec![vec![]]));
        let live: &'static [usize] = Box::leak(Box::new(vec![0]));
        let roots: &'static [usize] = Box::leak(Box::new(vec![0]));
        let styles = vec![CompiledStyle::from_value(&style)];
        let styles: &'static [CompiledStyle] = Box::leak(styles.into_boxed_slice());
        let source = FakeSource { children, live, roots, slot_count: 1 };
        (test_engine(source, styles), styles.to_vec())
    }

    fn params(style: serde_json::Value, cw: f32) -> Option<(usize, f32, f32)> {
        let (engine, _styles) = engine_with(style);
        engine.multicol_params(0, cw, 16.0)
    }

    #[test]
    fn normal_two_columns_baseline() {
        // columnCount 2 + 默认 normal gap = font_size(16)：
        // col_w = (400 - 16) / 2 = 192。
        let (n, col_w, gap) = params(json!({ "columnCount": "2" }), 400.0).unwrap();
        assert_eq!(n, 2);
        assert_eq!(gap, 16.0);
        assert_eq!(col_w, 192.0);
    }

    #[test]
    fn huge_column_count_is_capped_and_by_width_is_capped() {
        // 显式大数被封顶 1024。
        let (n, col_w, _gap) = params(json!({ "columnCount": "999999999" }), 4000.0).unwrap();
        assert_eq!(n, MAX_MULTICOL_COLUMNS);
        assert!(col_w.is_finite() && col_w >= 0.0);
        // width 路径：极小 column-width + 大容器 → by_width 封顶。
        let (n2, _, _) = params(json!({ "columnWidth": "0.001px" }), 100000.0).unwrap();
        assert_eq!(n2, MAX_MULTICOL_COLUMNS);
    }

    #[test]
    fn negative_and_nonfinite_gap_fall_back_to_font_size() {
        // 负 gap 是无效声明，按 normalmente：回退 font_size（16）。
        let (_, _, gap) = params(json!({ "columnCount": "2", "columnGap": "-50px" }), 400.0).unwrap();
        assert_eq!(gap, 16.0, "负 gap 回退 font_size");
            // 系数溢出 gap（+Inf）：回退 font_size，而不是把 col_w 算成负无穷。
        let (n, col_w, gap) = params(json!({ "columnCount": "2", "columnGap": "1e999em" }), 400.0).unwrap();
        assert_eq!((n, gap), (2, 16.0));
        assert_eq!(col_w, 192.0);
        assert!(col_w.is_finite());
    }

    #[test]
    fn nonfinite_column_width_does_not_collapse_via_width_path() {
        // columnWidth 系数 +Inf：width 必须被忽略；无 count 时整体不是
        // 多列（修复前 `(400)/(-?)` 形状会产出 n=1 之外的值或 col_w NaN）。
        assert_eq!(params(json!({ "columnWidth": "1e999%" }), 400.0), None);
        // columns 简写里的溢出宽度 token 同样被忽略。
        assert_eq!(params(json!({ "columns": "1e999px" }), 400.0), None);
    }

    #[test]
    fn nonfinite_container_width_is_not_multicol() {
        for cw in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -10.0] {
            assert_eq!(params(json!({ "columnCount": "2" }), cw), None, "cw={cw}");
        }
    }

    #[test]
    fn out_of_range_index_params_and_layout_are_safe() {
        let (mut engine, _styles) = engine_with(json!({ "columnCount": "2" }));
        assert_eq!(engine.multicol_params(999, 400.0, 16.0), None);
        let (h, escaped) = engine.multicol_layout(999, 0.0, 0.0, 400.0, 0.0, 16.0, None);
        assert_eq!((h, escaped), (0.0, 0.0));
    }
}
