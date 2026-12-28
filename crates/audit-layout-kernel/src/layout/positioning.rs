// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)
use super::*;

/// M1230: 非有限值不算定位尺寸/偏移。样式层对动态表达式已滤非有限，
/// 但缓存系数路径（Percent/Em/Rem/Ch 的系数由 numparse 直存）可为
/// ±Inf（如 `1e999%`、`1e999em`），乘以 basis/font 后仍非有限；
/// 这里在进入绝对定位公式前统一拒绝，None 语义与 auto/none 一致。
fn fin_opt(value: Option<f32>) -> Option<f32> {
    value.filter(|v| v.is_finite())
}

/// M1230: 非有限标量按 fallback 计（见 fin_opt 的系数来源说明）。
fn fin_or(value: f32, fallback: f32) -> f32 {
    if value.is_finite() { value } else { fallback }
}

/// M1230: 边值逐边净化为有限值。负边距是合法 CSS，保持原样；
/// 非有限边（系数溢出）按 0 计，避免 margin/padding/border 的
/// horizontal()/vertical() 和为 NaN/Inf 后毒化可用宽与锚点。
fn sanitize_edges(edges: Edges) -> Edges {
    Edges {
        top: fin_or(edges.top, 0.0),
        right: fin_or(edges.right, 0.0),
        bottom: fin_or(edges.bottom, 0.0),
        left: fin_or(edges.left, 0.0),
    }
}

impl<'a, S: LayoutSource<'a>> Engine<'a, S> {

    pub(super) fn shift_subtree(&mut self, root: usize, dx: f32, dy: f32) {
        // M1230: 非有限位移直接拒绝，否则整棵子树的 rect/content/行盒
        // 坐标被一次性毒成 NaN/Inf 并写回 out[]。
        if !dx.is_finite() || !dy.is_finite() {
            return;
        }
        let mut stack = vec![root];
        let mut members: Vec<usize> = Vec::new();
        // M1230: children 图去环去重。正常树无环无共享，但源数据若含环
        // （父子互指）旧实现会无限循环（成员表无界增长），含共享子节点
        // （菱形）会把同一节点平移两次；每个节点至多入表一次。
        let mut seen: std::collections::HashSet<usize> = std::collections::HashSet::new();
        while let Some(node) = stack.pop() {
            // M1230: 越界索引（野值子节点）不得穿透到 kids_of/out 下标。
            if node >= self.out.len() || !seen.insert(node) {
                continue;
            }
            members.push(node);
            for kid in self.kids_of(node).iter().copied() {
                stack.push(kid);
            }
        }
        for node in members {
            if node == root {
                continue;
            }
            self.mark_touched(node);
            if let Some(entry) = self.out[node].as_mut() {
                entry.rect[0] += dx;
                entry.rect[1] += dy;
                entry.content[0] += dx;
                entry.content[1] += dy;
                for line in entry.lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
            if let Some(lines) = self.lines_of.get_mut(node) {
                for line in lines.iter_mut() {
                    line.x += dx;
                    line.baseline += dy;
                }
            }
        }
    }


    /// 绝对定位：containing block 是最近定位祖先的 padding box。
    pub(super) fn layout_absolute(&mut self, index: usize, base: [f32; 4], font: f32) -> Laid {
        // M1230: index 越界不得穿透到 style_of/out 下标（野值调用点）。
        if index >= self.out.len() {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let style_value = self.style_of(index);
        if if crate::layout::WASM_BODY6_FAST { style_value.is_display_none() } else { self.is_display_none(index) } {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        let font_size = if crate::layout::WASM_BODY6_FAST { self.font_size_for(style_value, font) } else { self.font_size_of(index, font) };
        // M1230: base 为非有限/负尺寸时整条定位公式无意义（包含块来自
        // 上层测量，畸形值可沿调用链传入）；零尺寸包含块仍合法 layout。
        if !base.iter().all(|v| v.is_finite()) || base[2] < 0.0 || base[3] < 0.0 {
            return Laid { rect: [0.0, 0.0, 0.0, 0.0], content: [0.0, 0.0, 0.0, 0.0], bottom_margin: 0.0 };
        }
        // M1230: font 继承链可传非有限值（上层 font_size_pre 直接返回预解析
        // 值）；非有限字号让所有 em/rem 长度与行盒全毒。回退到 16px 基线，
        // 与 font_size_for 对非正字号的回退口径一致。
        let font = if font.is_finite() && font > 0.0 { font } else { 16.0 };
        let margin = sanitize_edges(self.margin_edges(index, &style_value, base[2], font_size));
        let padding = sanitize_edges(self.padding_edges(index, &style_value, base[2], font_size));
        let border = sanitize_edges(self.border_edges(index, &style_value, base[2], font_size));
        let box_sizing = if crate::layout::WASM_BODY6_FAST { "" } else { self.field_keyword(index, Field::BoxSizing, "content-box") };
        let border_box = if crate::layout::WASM_BODY6_FAST { style_value.is_border_box() } else { box_sizing == "border-box" };
        let chrome = padding.horizontal() + border.horizontal();
        let chrome_v = padding.vertical() + border.vertical();
        // M1230: inset 与显式尺寸先滤非有限（None = 未指定，与 auto 一致）。
        // 关键路径是百分比/系数溢出：`left: -1e999%` 的系数为 -Inf，乘以
        // base 后 border_x = base[0] + (-Inf) + margin.left = -Inf，
        // 且 `-Inf.max(0.0)` 在 f32::max 下仍是 -Inf 毒化 content_w。
        let left = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.left_len(base[2], font_size) } else { self.length_key(index, "left", base[2], font_size) });
        let right = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.right_len(base[2], font_size) } else { self.length_key(index, "right", base[2], font_size) });
        let top = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.top_len(base[3], font_size) } else { self.length_key(index, "top", base[3], font_size) });
        let bottom = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.bottom_len(base[3], font_size) } else { self.length_key(index, "bottom", base[3], font_size) });
        let width_css = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.width_len(base[2], font_size) } else { self.length_key(index, "width", base[2], font_size) });
        let height_css = fin_opt(if crate::layout::WASM_BODY6_FAST { style_value.height_len(base[3], font_size) } else { self.length_key(index, "height", base[3], font_size) });

        let content_w = match width_css {
            Some(value) => {
                let mut inner = value;
                if border_box { inner -= chrome; }
                inner.max(0.0)
            }
            None => match (left, right) {
                (Some(l), Some(r)) => (base[2] - l - r - margin.horizontal() - chrome).max(0.0),
                // 只给一侧 inset：宽度是 **shrink-to-fit** = min(max-content, 可用宽)，
                // 不是包含块整宽。按整宽算的话关卡卡徽标会变成横贯卡片的长条，
                // `right:6px` 也就落到外面去了。
                (l, r) => {
                    let offset = l.or(r).unwrap_or(0.0);
                    let available = (base[2] - margin.horizontal() - chrome - offset).max(0.0);
                    // CSS 2.1 §10.3.7 / CSS Sizing §5.1：shrink-to-fit = min(max(min-content, available), max-content)。
                    // 补上 min-content 下限：left/right inset 较大使 available 低于内容最小宽时（如 left:50% 的
                    // 4 个 min-width:44px 按钮 flex 栏 available 183 < min-content 191），不能被压破最小内容宽。
                    // M1230: 内在宽来自内容量测路径，同样可能非有限
                    // （文本度量溢出/负步进累加）；available/min/max 三者
                    // 都进 max().min() 链，任一非有限即短路整链：+Inf 的
                    // available 会被 min(max_content) 截住尚可，NaN 则直通。
                    let max_content = fin_or(self.intrinsic_width(index, base[2], font_size), 0.0);
                    let min_content = fin_or(self.min_content_width(index, base[2], font_size), 0.0);
                    min_content.max(available).min(max_content).max(0.0)
                }
            },
        };
        let content_h = match height_css {
            Some(value) => {
                let mut inner = value;
                if border_box { inner -= chrome_v; }
                inner.max(0.0)
            }
            None => match (top, bottom) {
                (Some(t), Some(b)) => (base[3] - t - b - margin.vertical() - chrome_v).max(0.0),
                _ => 0.0,
            },
        };
        // min/max-width/height must clamp the size BEFORE it feeds a right/bottom
        // anchor: layout_box would otherwise widen the box after border_x/y were
        // derived from the unclamped shrink-to-fit size and overflow the inset
        // (boxhead .hud-tr right:1.2rem + min-width:7rem). Same box-sizing
        // semantics as layout_box; percentage min/max resolve against base as usual.
        // M1230: min/max 先滤非有限再经 shrink_w。与 insets 同源（系数
        // 可为 ±Inf）：+Inf 的 max-width 在 clamp_to 里 `out > limit`
        // 恒 false 恰好无害，但 +Inf 的 min-width 会在
        // `out < limit` 为 true 时把 content 直接拉成 +Inf 进
        // border_x 与 layout_box 的 forced 宽；NaN 的任一界则让
        // 对应的比较恒 false 而被静默忽略——两种结果都不可接受，
        // 统一按“该界未声明”（None）处理。
        let shrink_w = |value: Option<f32>| fin_opt(value).map(|px| if border_box { (px - chrome).max(0.0) } else { px.max(0.0) });
        let min_w = shrink_w(if crate::layout::WASM_BODY6_FAST { style_value.min_width_len(base[2], font_size) } else { self.length_key(index, "minWidth", base[2], font_size) });
        let max_w = shrink_w(if crate::layout::WASM_BODY6_FAST { style_value.max_width_len(base[2], font_size) } else { self.length_key(index, "maxWidth", base[2], font_size) });
        let shrink_h = |value: Option<f32>| fin_opt(value).map(|px| if border_box { (px - chrome_v).max(0.0) } else { px.max(0.0) });
        let min_h = shrink_h(if crate::layout::WASM_BODY6_FAST { style_value.min_height_len(base[3], font_size) } else { self.length_key(index, "minHeight", base[3], font_size) });
        let max_h = shrink_h(if crate::layout::WASM_BODY6_FAST { style_value.max_height_len(base[3], font_size) } else { self.length_key(index, "maxHeight", base[3], font_size) });
        // M1230: clamp_to 的比较式对非有限值恒 false 时是恒等的
        // （NaN 透传、+Inf 在 out > limit 为 true 时被 max 拉住…），
        // 但 content_w/h 的公式输入（insets/chrome/内在宽）已逐一净化，
        // 此处只需防乘法溢出到 +Inf 的边界（如 -1e-30% × 200 的符号
        // 残留）——统一收敛为有限值再进锚点式。
        let content_w = fin_or(clamp_to(fin_or(content_w, 0.0), min_w, max_w), 0.0);
        let content_h = fin_or(clamp_to(fin_or(content_h, 0.0), min_h, max_h), 0.0);
        let border_x = match (left, right) {
            (Some(value), _) => base[0] + value + margin.left,
            (None, Some(value)) => base[0] + base[2] - value - margin.right - (content_w + chrome),
            _ => base[0] + margin.left,
        };
        let mut border_y = match (top, bottom) {
            (Some(value), _) => base[1] + value + margin.top,
            (None, Some(value)) => base[1] + base[3] - value - margin.bottom - (content_h + chrome_v),
            _ => base[1] + margin.top,
        };
        let forced_h = if height_css.is_some() || (top.is_some() && bottom.is_some()) { Some(content_h) } else { None };
        // 只给 bottom 且高度由内容决定：上面的 border_y 是按 auto=0 算的，直接画会把
        // 元素顶到 bottom 位置，实际盒高再往下长出去（羊了个羊工具栏/卡槽下移、被截断）。
        // 先在临时 y 上跑一遍拿到真实高度，再按底边对齐重排一次。
        if top.is_none() && bottom.is_some() && forced_h.is_none() {
            let probe = self.layout_box_measure(index, border_x, 0.0, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[]);
            // M1230: 探针高非有限时 bottom 锚点式整体失效；按探针高 0 处理
            // （元素贴底边排），而不是把 NaN/Inf 写进 border_y 毒化整棵盒。
            let probe_h = fin_or(probe.rect[3], 0.0);
            border_y = base[1] + base[3] - bottom.unwrap() - margin.bottom - probe_h;
        }
        self.layout_box(index, border_x, border_y, base[2], base[3], font, Some(base), Some((content_w, forced_h)), &[])
    }
}

#[cfg(test)]
mod audit_inv_tests {
    use super::*;
    use crate::layout::CompiledStyle;
    use serde_json::json;

    // M1230 切片 A：纯标量不变量（无 Engine 依赖）。
    #[test]
    fn nonfinite_lengths_are_rejected_but_finite_ones_survive() {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            assert_eq!(fin_opt(Some(bad)), None, "{bad} must be rejected");
            assert_eq!(fin_or(bad, 7.0), 7.0);
        }
        assert_eq!(fin_opt(Some(-12.5)), Some(-12.5), "负 inset/负边距是合法 CSS");
        assert_eq!(fin_opt(None), None);
        assert_eq!(fin_or(3.25, 0.0), 3.25);
    }

    #[test]
    fn sanitize_edges_zeroes_only_nonfinite_sides() {
        let out = sanitize_edges(Edges {
            top: f32::NAN,
            right: -4.0,
            bottom: f32::INFINITY,
            left: 9.0,
        });
        assert_eq!(out.top, 0.0);
        assert_eq!(out.right, -4.0, "负边距保持");
        assert_eq!(out.bottom, 0.0);
        assert_eq!(out.left, 9.0);
        assert!(out.horizontal().is_finite() && out.vertical().is_finite());
    }

    #[test]
    fn coefficient_overflow_stays_nonfinite_through_percent_em_scaling() {
        // 文档化 M1230 修复的系数路径：`1e999%` 的系数经 numparse 为
        // +Inf，Percent 乘 basis 后仍非有限，必须由 fin_opt 在定位点过滤。
        let style = CompiledStyle::from_value(&json!({
            "left": "1e999%", "minWidth": "1e999em", "width": "1e999%"
        }));
        let left = style.left_len(200.0, 16.0);
        assert_eq!(fin_opt(left), None, "left_len={left:?} must be filtered");
        let min_w = style.min_width_len(200.0, 16.0);
        assert_eq!(fin_opt(min_w), None, "min_width_len={min_w:?} must be filtered");
        let width = style.width_len(200.0, 16.0);
        assert_eq!(fin_opt(width), None, "width_len={width:?} must be filtered");
        // 有限百分比不受影响。
        let ok = CompiledStyle::from_value(&json!({ "left": "50%" }));
        assert_eq!(fin_opt(ok.left_len(200.0, 16.0)), Some(100.0));
    }

    // ---- 切片 B：Engine 集成（假源最小实现，节点为块级空节点） ----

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
        }
    }

    fn box_rec(x: f32) -> BoxRecord {
        BoxRecord {
            rect: [x, 0.0, 10.0, 10.0],
            content: [x, 0.0, 10.0, 10.0],
            lines: vec![LineBox { start: 0, end: 1, x, width: 5.0, baseline: 8.0 }],
        }
    }

    #[test]
    fn shift_subtree_rejects_nonfinite_and_skips_cycles_and_diamonds_once() {
        // 环：0 -> 1 -> 0；钻石：2 -> {3,4} -> 5。旧实现环会死循环、
        // 钻石 5 会被平移两次（x+=10 变 20）。
        let children: Vec<Vec<usize>> = vec![
            vec![1],
            vec![0],
            vec![3, 4],
            vec![5],
            vec![5],
            vec![],
            vec![999],
        ];
        let live: Vec<usize> = (0..7).collect();
        let styles: Vec<CompiledStyle> = (0..7)
            .map(|_| CompiledStyle::from_value(&json!({})))
            .collect();
        let source = FakeSource { children: &children, live: &live, roots: &[0], slot_count: 7 };
        let mut engine = test_engine(source, &styles);
        for i in 0..6 {
            engine.out[i] = Some(box_rec(i as f32));
        }
        engine.out[6] = Some(box_rec(60.0));

        // 非有限位移拒绝：整棵不动。
        engine.shift_subtree(2, f32::NAN, 0.0);
        assert_eq!(engine.out[3].as_ref().unwrap().rect[0], 3.0);
        assert_eq!(engine.out[5].as_ref().unwrap().rect[0], 5.0);

        // 钻石：5 只平移一次；越界子节点 999（挂在 6 下，经 2 不可达）不触发。
        engine.shift_subtree(2, 10.0, 0.0);
        assert_eq!(engine.out[2].as_ref().unwrap().rect[0], 2.0, "root 不动");
        assert_eq!(engine.out[3].as_ref().unwrap().rect[0], 13.0);
        assert_eq!(engine.out[4].as_ref().unwrap().rect[0], 14.0);
        assert_eq!(engine.out[5].as_ref().unwrap().rect[0], 15.0, "共享子节点只平移一次");
        // 行盒双写（out.lines + lines_of）都在：此处 out.lines 随矩形同步。
        assert_eq!(engine.out[5].as_ref().unwrap().lines[0].x, 5.0 + 10.0);

        // 环不死循环（测试能返回即证），且成员只移一次。
        engine.shift_subtree(0, 1.0, 0.0);
        assert_eq!(engine.out[0].as_ref().unwrap().rect[0], 0.0);
        assert_eq!(engine.out[1].as_ref().unwrap().rect[0], 2.0);
    }

    #[test]
    fn layout_absolute_survives_nonfinite_base_and_overflow_insets() {
        let children: Vec<Vec<usize>> = vec![vec![]];
        let live = [0usize];
        // 注：minWidth 系数溢出的过滤由标量用例
        // coefficient_overflow_stays_nonfinite_through_percent_em_scaling
        // 覆盖；此处集成用例只放溢出 left，因为 layout_box（scope 外）
        // 会重新解析 min-width 再夹一次，其非有限重夹属下游独立缺陷。
        let styles = [CompiledStyle::from_value(&json!({
            "position": "absolute", "left": "1e999%", "width": "50%",
            "height": "10px"
        }))];
        let source = FakeSource { children: &children, live: &live, roots: &[0], slot_count: 1 };
        let mut engine = test_engine(source, &styles);

        // 非有限包含块 -> 零盒返回，不 panic。
        let laid = engine.layout_absolute(0, [0.0, 0.0, f32::NAN, 100.0], 16.0);
        assert_eq!(laid.rect, [0.0; 4]);
        assert!(laid.rect.iter().all(|v| v.is_finite()));

        // 系数溢出的 left/minWidth 被过滤：按无 inset + 无 min-width 定位，
        // x = base.x + margin.left(0) = 0。rect 宽必须有限——这是定位路径
        // 的硬不变量：非有限 forced 宽不得进入 layout_box（box_model 内部
        // 还会用同一 min-width 再夹一次，但那是下游纵深防御，本文件断言的是
        // 传入前的净化结果）。
        let laid = engine.layout_absolute(0, [0.0, 0.0, 200.0, 100.0], 16.0);
        assert!(laid.rect.iter().all(|v| v.is_finite()), "rect={:?}", laid.rect);
        assert_eq!(laid.rect[0], 0.0);
        assert_eq!(laid.rect[2], 100.0, "50% of 200, overflow left filtered");
    }

    #[test]
    fn layout_absolute_out_of_range_index_is_zero_box() {
        let children: Vec<Vec<usize>> = vec![vec![]];
        let live = [0usize];
        let styles = [CompiledStyle::from_value(&json!({}))];
        let source = FakeSource { children: &children, live: &live, roots: &[0], slot_count: 1 };
        let mut engine = test_engine(source, &styles);
        let laid = engine.layout_absolute(999, [0.0, 0.0, 200.0, 100.0], 16.0);
        assert_eq!(laid.rect, [0.0; 4]);
    }
}
