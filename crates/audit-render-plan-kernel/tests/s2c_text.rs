//! M268 S2c text decoration / selection / ellipsis / text-gradient slice tests.
//!
//! Direct-row kernel tests: text metadata descriptor rows live in the styles
//! table (kind 1 decoration, 2 selection, 3 ellipsis, 4 text gradient, 5 text
//! paint); the text node `rect_flags` bits 8..31 hold the 1-based TEXT_PAINT
//! descriptor id, run row words 13/14 hold decoration / ellipsis descriptor
//! ids and run word 15 is reserved zero.

use audit_render_plan_kernel as kernel;
use kernel::plan::{build_plan, write_item_row, PlanError, PlanInput, Viewport};
use kernel::{
    DECO_LINE_LINE_THROUGH, DECO_LINE_OVERLINE, DECO_LINE_UNDERLINE, DECO_STYLE_DASHED,
    DECO_STYLE_DOTTED, DECO_STYLE_DOUBLE, DECO_STYLE_SOLID, DECO_STYLE_WAVY,
    FEATURE_TEXT_GRADIENT_STOPS, GLYPH_STRIDE_U32, GRADIENT_STOP_STRIDE_U32, GRADIENT_STRIDE_U32,
    ITEM_OFF_TEXT_META, ITEM_OFF_TEXT_META2, ITEM_STRIDE_FLOATS, NODE_KIND_ELEMENT, NODE_KIND_TEXT,
    NODE_STRIDE_U32, ROLE_CODE_GLYPH, ROLE_CODE_SELECTION, ROLE_CODE_TEXT_DECORATION,
    RUN_STRIDE_U32, STYLE_STRIDE_U32, TEXT_GRADIENT_STOP_START, TEXT_GRADIENT_STOP_WORDS,
    TEXT_META_DECORATION, TEXT_META_DECO_LINE_SHIFT, TEXT_META_DECO_STYLE_SHIFT, TEXT_META_ELLIPSIS,
    TEXT_META_KIND_DECORATION, TEXT_META_KIND_ELLIPSIS, TEXT_META_KIND_SELECTION,
    TEXT_META_KIND_TEXT_GRADIENT, TEXT_META_KIND_TEXT_PAINT, TEXT_META_MAGIC, TEXT_META_SELECTED,
    TEXT_META_SELECTION, TEXT_META_TEXT_GRADIENT, TRANSFORM_STRIDE_U32,
};

fn f32w(v: f32) -> u32 {
    v.to_bits()
}

fn assert_color(got: [f64; 4], want: [f32; 4]) {
    for i in 0..4 {
        assert!(
            (got[i] - want[i] as f64).abs() < 1e-6,
            "color {got:?} != {want:?}"
        );
    }
}

fn viewport() -> Viewport {
    Viewport {
        width: 400.0,
        height: 200.0,
        dpr: 1.0,
        scroll_x: 0.0,
        scroll_y: 0.0,
    }
}

fn base_style(color: [f32; 4]) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    row[1] = 2; // display block
    row[4] = 1; // overflow visible
    for i in 0..4 {
        row[93 + i] = f32w(color[i]);
    }
    row
}

fn with_font_size(mut row: Vec<u32>, px: f32) -> Vec<u32> {
    row[75] = 1;
    row[76] = f32w(px);
    row
}

fn decoration_row(flags: u32, thickness: Option<f32>, offset: Option<f32>, color: Option<[f32; 4]>) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    let mut f = flags;
    if thickness.is_some() {
        f |= 1 << 7;
    }
    if offset.is_some() {
        f |= 1 << 8;
    }
    if color.is_some() {
        f |= 1 << 9;
    }
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_DECORATION;
    row[1] = f;
    if let Some(t) = thickness {
        row[2] = f32w(t);
    }
    if let Some(o) = offset {
        row[3] = f32w(o);
    }
    if let Some(c) = color {
        for i in 0..4 {
            row[4 + i] = f32w(c[i]);
        }
    }
    row
}

fn deco_flags(lines: u32, style: u32) -> u32 {
    lines | (style << 4)
}

fn selection_row(background: Option<[f32; 4]>, foreground: Option<[f32; 4]>) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    let mut flags = 0u32;
    if background.is_some() {
        flags |= 1;
    }
    if foreground.is_some() {
        flags |= 2;
    }
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_SELECTION;
    row[1] = flags;
    if let Some(bg) = background {
        for i in 0..4 {
            row[2 + i] = f32w(bg[i]);
        }
    }
    if let Some(fg) = foreground {
        for i in 0..4 {
            row[6 + i] = f32w(fg[i]);
        }
    }
    row
}

#[allow(clippy::too_many_arguments)]
fn ellipsis_row(
    right_edge: f32,
    advance: Option<f32>,
    already: bool,
    y_rel: Option<f32>,
    w: f32,
    h: f32,
    color: Option<[f32; 4]>,
    stroke: Option<(f32, [f32; 4])>,
    fill: Option<[f32; 4]>,
    pinned: Option<u32>,
) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    let mut flags = 0u32;
    if color.is_some() {
        flags |= 1;
    }
    if stroke.is_some() {
        flags |= 2;
    }
    if y_rel.is_some() {
        flags |= 4;
    }
    if fill.is_some() {
        flags |= 8;
    }
    if already {
        flags |= 16;
    }
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_ELLIPSIS;
    row[1] = flags;
    row[2] = f32w(right_edge);
    row[3] = f32w(advance.unwrap_or(f32::NAN));
    if let Some(y) = y_rel {
        row[4] = f32w(y);
    }
    row[5] = f32w(w);
    row[6] = f32w(h);
    row[7] = f32w(0.0);
    row[8] = f32w(0.0);
    row[9] = f32w(1.0);
    row[10] = f32w(1.0);
    row[11] = f32w(2.0);
    if let Some(c) = color {
        for i in 0..4 {
            row[12 + i] = f32w(c[i]);
        }
    }
    if let Some((sw, sc)) = stroke {
        row[16] = f32w(sw);
        for i in 0..4 {
            row[17 + i] = f32w(sc[i]);
        }
    }
    if let Some(c) = fill {
        for i in 0..4 {
            row[21 + i] = f32w(c[i]);
        }
    }
    row[25] = pinned.unwrap_or(u32::MAX);
    row
}

fn gradient_row(radial: bool, repeating: bool, angle: f32, frame: [f32; 4], stops: &[(f32, [f32; 4])]) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_TEXT_GRADIENT;
    row[1] = (if repeating { 1 } else { 0 }) | (if radial { 2 } else { 0 });
    row[2] = f32w(angle);
    row[3] = f32w(f32::NAN);
    row[4] = f32w(f32::NAN);
    row[5] = f32w(f32::NAN);
    row[6] = f32w(f32::NAN);
    row[7] = f32w(f32::NAN);
    for i in 0..4 {
        row[8 + i] = f32w(frame[i]);
    }
    row[12] = stops.len() as u32;
    for (i, (offset, color)) in stops.iter().enumerate() {
        let base = TEXT_GRADIENT_STOP_START + i * TEXT_GRADIENT_STOP_WORDS;
        row[base] = f32w(*offset);
        for k in 0..4 {
            row[base + 1 + k] = f32w(color[k]);
        }
    }
    row
}

fn paint_row(selection_ref: u32, gradient_ref: u32) -> Vec<u32> {
    let mut row = vec![0u32; STYLE_STRIDE_U32];
    row[0] = TEXT_META_MAGIC | TEXT_META_KIND_TEXT_PAINT;
    let mut flags = 0u32;
    if selection_ref != 0 {
        flags |= 1;
    }
    if gradient_ref != 0 {
        flags |= 2;
    }
    row[1] = flags;
    row[2] = selection_ref;
    row[3] = gradient_ref;
    row
}

struct Scene {
    nodes: Vec<u32>,
    children: Vec<u32>,
    styles: Vec<u32>,
    runs: Vec<u32>,
    glyphs: Vec<u32>,
}

impl Scene {
    fn new() -> Self {
        Scene {
            nodes: Vec::new(),
            children: Vec::new(),
            styles: Vec::new(),
            runs: Vec::new(),
            glyphs: Vec::new(),
        }
    }

    fn add_style(&mut self, row: Vec<u32>) -> u32 {
        let index = self.styles.len() / STYLE_STRIDE_U32;
        self.styles.extend_from_slice(&row);
        index as u32
    }

    fn add_root(&mut self, style: u32, child_count: u32, rect: [f32; 4]) -> usize {
        let index = self.nodes.len() / NODE_STRIDE_U32;
        let mut row = [0u32; NODE_STRIDE_U32];
        row[0] = u32::MAX;
        row[1] = 0;
        row[2] = child_count;
        row[3] = 1;
        row[4] = style;
        row[5] = u32::MAX;
        row[6] = NODE_KIND_ELEMENT;
        row[7] = 1;
        for i in 0..4 {
            row[8 + i] = f32w(rect[i]);
        }
        self.nodes.extend_from_slice(&row);
        index
    }

    fn add_text(&mut self, parent: u32, style: u32, flags: u32, run_row: u32, rect: [f32; 4]) -> usize {
        let index = self.nodes.len() / NODE_STRIDE_U32;
        let mut row = [0u32; NODE_STRIDE_U32];
        row[0] = parent;
        row[1] = 0;
        row[2] = 0;
        row[3] = 2;
        row[4] = style;
        row[5] = run_row;
        row[6] = NODE_KIND_TEXT;
        row[7] = flags | 1;
        for i in 0..4 {
            row[8 + i] = f32w(rect[i]);
        }
        self.nodes.extend_from_slice(&row);
        index
    }

    /// Add one run row; returns its run row index. `words` overrides run words 13/14/15.
    fn add_run(
        &mut self,
        rect: Option<[f32; 4]>,
        glyphs: &[([f32; 4], [f32; 4], Option<[f32; 4]>, bool)],
        meta: [u32; 3],
    ) -> u32 {
        let run_index = self.runs.len() / RUN_STRIDE_U32;
        let glyph_start = self.glyphs.len() / GLYPH_STRIDE_U32;
        for (grect, uvs, color, selected) in glyphs {
            let mut g = [0u32; GLYPH_STRIDE_U32];
            for i in 0..4 {
                g[i] = f32w(grect[i]);
                g[4 + i] = f32w(uvs[i]);
                if let Some(c) = color {
                    g[8 + i] = f32w(c[i]);
                }
            }
            g[12] = (if color.is_some() { 1 } else { 0 }) | (if *selected { 4 } else { 0 });
            g[13] = f32w(3.0);
            self.glyphs.extend_from_slice(&g);
        }
        let glyph_count = self.glyphs.len() / GLYPH_STRIDE_U32 - glyph_start;
        let mut r = [0u32; RUN_STRIDE_U32];
        if let Some(rr) = rect {
            for i in 0..4 {
                r[i] = f32w(rr[i]);
            }
        }
        r[4] = glyph_start as u32;
        r[5] = glyph_count as u32;
        r[6] = 4 | 2;
        r[11] = f32w(0.0);
        r[12] = u32::MAX;
        r[13] = meta[0];
        r[14] = meta[1];
        r[15] = meta[2];
        self.runs.extend_from_slice(&r);
        run_index as u32
    }

    fn build(&self) -> Result<kernel::plan::PlanOutput, PlanError> {
        let input = PlanInput {
            viewport: viewport(),
            nodes: &self.nodes,
            children: &self.children,
            styles: &self.styles,
            runs: &self.runs,
            glyphs: &self.glyphs,
            gradients: &[],
            gradient_stops: &[],
            transforms: &[],
        };
        build_plan(&input)
    }
}

fn item_rows(output: &kernel::plan::PlanOutput) -> Vec<Vec<f32>> {
    let mut flat = Vec::new();
    for item in &output.items {
        write_item_row(item, &mut flat);
    }
    flat.chunks(ITEM_STRIDE_FLOATS).map(|c| c.to_vec()).collect()
}

fn single_run_scene(style: Vec<u32>, text_flags_extra: u32, glyphs: &[([f32; 4], [f32; 4], Option<[f32; 4]>, bool)], run_meta: [u32; 3], run_rect: [f32; 4]) -> Scene {
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let text_style = scene.add_style(style);
    let run_row = scene.add_run(Some(run_rect), glyphs, run_meta);
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, text_flags_extra, run_row, run_rect);
    scene
}

const G: [f32; 4] = [10.0, 10.0, 10.0, 20.0];
const UV: [f32; 4] = [0.0, 0.0, 0.5, 0.5];

fn glyph_at(x: f32, y: f32, w: f32, h: f32, selected: bool) -> ([f32; 4], [f32; 4], Option<[f32; 4]>, bool) {
    ([x, y, w, h], UV, None, selected)
}

#[test]
fn decoration_solid_underline_merges_glyphs_and_meta_bits() {
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let deco = scene.add_style(decoration_row(deco_flags(1, DECO_STYLE_SOLID), Some(2.0), None, Some([1.0, 0.0, 0.0, 1.0])));
    let text_style = scene.add_style(with_font_size(base_style([0.1, 0.2, 0.3, 1.0]), 20.0));
    // Two adjacent glyphs on one baseline: one merged underline segment.
    let run_row = scene.add_run(
        Some([10.0, 10.0, 30.0, 20.0]),
        &[glyph_at(10.0, 10.0, 10.0, 20.0, false), glyph_at(20.0, 10.0, 20.0, 20.0, false)],
        [deco + 1, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 10.0, 30.0, 20.0]);
    let output = scene.build().unwrap();
    assert_eq!(output.items.len(), 3, "2 glyphs + 1 underline bar");
    assert_eq!(output.items[0].role, ROLE_CODE_GLYPH);
    assert_eq!(output.items[1].role, ROLE_CODE_GLYPH);
    let bar = &output.items[2];
    assert_eq!(bar.role, ROLE_CODE_TEXT_DECORATION);
    assert_eq!(bar.kind, 1.0);
    // baseline = y + 0.8 * h = 10 + 16 = 26; auto offset = 0.1em = 2 -> y = 28.
    assert_eq!(bar.rect, [10.0, 28.0, 30.0, 2.0]);
    assert_eq!(bar.color, [1.0, 0.0, 0.0, 1.0]);
    assert_eq!(bar.opacity, 1.0);
    assert_eq!(bar.pseudo, 0);
    assert_eq!(bar.placeholder, false);
    let rows = item_rows(&output);
    let meta = rows[2][ITEM_OFF_TEXT_META] as u32;
    assert_eq!(meta, TEXT_META_DECORATION | (DECO_LINE_UNDERLINE << TEXT_META_DECO_LINE_SHIFT));
    assert_eq!(rows[2][ITEM_OFF_TEXT_META2], 0.0);
    assert_eq!(rows[0][ITEM_OFF_TEXT_META], 0.0);
    // instance packing: BOX role does not alter the 44-float contract.
    let mut instances = vec![0.0f32; 3 * 44];
    for (i, item) in output.items.iter().enumerate() {
        kernel::pack::write_instance(&mut instances, i, item);
    }
    assert_eq!(instances[2 * 44], 10.0);
    assert_eq!(instances[2 * 44 + 1], 28.0);
    assert_eq!(instances[2 * 44 + 2], 30.0);
    assert_eq!(instances[2 * 44 + 3], 2.0);
    assert_eq!(instances[2 * 44 + 4], 1.0); // aMatLoc1 identity
    assert_eq!(instances[2 * 44 + 20], 1.0); // kind BOX
    assert_eq!(instances[2 * 44 + 22], -1.0); // auxHandle -1
    assert_eq!(instances[2 * 44 + 23], 0.0); // flags 0
}

#[test]
fn decoration_all_styles_and_lines_match_js_geometry() {
    // dashed + double + dotted + wavy + overline + line-through + blink
    let cases: Vec<(u32, u32, Vec<[f64; 4]>)> = vec![
        (
            deco_flags(2, DECO_STYLE_SOLID),
            DECO_LINE_OVERLINE,
            // overline: max(y, y + max(0,(h-size)/2)) ; h=20 size=20 -> y=10
            vec![[10.0, 10.0, 10.0, 2.0]],
        ),
        (
            deco_flags(4, DECO_STYLE_SOLID),
            DECO_LINE_LINE_THROUGH,
            // y + 0.8h - 0.5*size = 10+16-10 = 16
            vec![[10.0, 16.0, 10.0, 2.0]],
        ),
        (
            deco_flags(1, DECO_STYLE_DOUBLE),
            DECO_LINE_UNDERLINE,
            // y=28 and y=28+4=32
            vec![[10.0, 28.0, 10.0, 2.0], [10.0, 32.0, 10.0, 2.0]],
        ),
        (
            deco_flags(1, DECO_STYLE_DOTTED),
            DECO_LINE_UNDERLINE,
            // x = 10, 14, 18 (thickness*2 = 4) each width 2 until 20-1e-9
            vec![
                [10.0, 28.0, 2.0, 2.0],
                [14.0, 28.0, 2.0, 2.0],
                [18.0, 28.0, 2.0, 2.0],
            ],
        ),
        (
            deco_flags(1, DECO_STYLE_DASHED),
            DECO_LINE_UNDERLINE,
            // dash = max(4, 20*0.35=7) = 7; x=10 then 24 out (limit 20-eps)
            vec![[10.0, 28.0, 7.0, 2.0]],
        ),
        (
            deco_flags(1, DECO_STYLE_WAVY),
            DECO_LINE_UNDERLINE,
            // wavelength = max(20,2)=20, half=10; x=10 row 28 w=10; x=20 out
            vec![[10.0, 28.0, 10.0, 2.0]],
        ),
        (deco_flags(8, DECO_STYLE_SOLID), 0, vec![]),
    ];
    for (flags, _line, expected) in cases {
        let mut scene = Scene::new();
        let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
        let deco = scene.add_style(decoration_row(flags, Some(2.0), None, Some([0.0, 0.0, 1.0, 1.0])));
        let text_style = scene.add_style(with_font_size(base_style([1.0, 1.0, 1.0, 1.0]), 20.0));
        let run_row = scene.add_run(
            Some([10.0, 10.0, 10.0, 20.0]),
            &[glyph_at(10.0, 10.0, 10.0, 20.0, false)],
            [deco + 1, 0, 0],
        );
        scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
        scene.children.push(1);
        scene.add_text(0, text_style, 0, run_row, [10.0, 10.0, 10.0, 20.0]);
        let output = scene.build().unwrap();
        let bars: Vec<[f64; 4]> = output
            .items
            .iter()
            .filter(|it| it.role == ROLE_CODE_TEXT_DECORATION)
            .map(|it| it.rect)
            .collect();
        assert_eq!(bars.len(), expected.len(), "flags {flags:#x}");
        for (got, want) in bars.iter().zip(expected.iter()) {
            for k in 0..4 {
                assert!((got[k] - want[k]).abs() < 1e-9, "flags {flags:#x} got {got:?} want {want:?}");
            }
        }
        let styles: Vec<u32> = output
            .items
            .iter()
            .filter(|it| it.role == ROLE_CODE_TEXT_DECORATION)
            .map(|it| it.text_meta >> TEXT_META_DECO_STYLE_SHIFT & 0x7)
            .collect();
        if !styles.is_empty() {
            assert_eq!(styles[0], (flags >> 4) & 0x7);
        }
    }
}

#[test]
fn decoration_auto_thickness_offset_color_fallback_and_opacity() {
    // Auto thickness = max(1, 5% * 20) = 1; auto underline offset = 0.1em = 2.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let deco = scene.add_style(decoration_row(deco_flags(1, DECO_STYLE_SOLID), None, None, None));
    let text_style = scene.add_style(with_font_size(base_style([0.25, 0.5, 0.75, 0.8]), 20.0));
    let run_row = scene.add_run(
        Some([10.0, 10.0, 10.0, 20.0]),
        &[glyph_at(10.0, 10.0, 10.0, 20.0, false)],
        [deco + 1, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 10.0, 10.0, 20.0]);
    let output = scene.build().unwrap();
    let bar = output.items.iter().find(|it| it.role == ROLE_CODE_TEXT_DECORATION).unwrap();
    assert_eq!(bar.rect, [10.0, 28.0, 10.0, 1.0]);
    assert_color(bar.color, [0.25, 0.5, 0.75, 0.8]);
}

#[test]
fn decoration_alpha_zero_or_opacity_zero_emits_no_bars() {
    for (color, opacity) in [(Some([1.0, 0.0, 0.0, 0.0]), 1.0f32), (Some([1.0, 0.0, 0.0, 1.0]), 0.0f32)] {
        let mut scene = Scene::new();
        let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
        let deco = scene.add_style(decoration_row(deco_flags(1, DECO_STYLE_SOLID), Some(2.0), None, color));
        let mut ts = with_font_size(base_style([1.0, 1.0, 1.0, 1.0]), 20.0);
        if opacity == 0.0 {
            ts[83] = 1;
            ts[84] = f32w(0.0);
        }
        let text_style = scene.add_style(ts);
        let run_row = scene.add_run(
            Some([10.0, 10.0, 10.0, 20.0]),
            &[glyph_at(10.0, 10.0, 10.0, 20.0, false)],
            [deco + 1, 0, 0],
        );
        scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
        scene.children.push(1);
        scene.add_text(0, text_style, 0, run_row, [10.0, 10.0, 10.0, 20.0]);
        let output = scene.build().unwrap();
        assert!(output.items.iter().all(|it| it.role != ROLE_CODE_TEXT_DECORATION));
    }
}

#[test]
fn selection_highlights_emit_before_glyphs_merge_segments_and_recolor() {
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let sel = scene.add_style(selection_row(Some([0.0, 0.0, 1.0, 0.5]), Some([1.0, 1.0, 1.0, 1.0])));
    let text_style = scene.add_style(with_font_size(base_style([0.2, 0.2, 0.2, 1.0]), 16.0));
    let run_row = scene.add_run(
        Some([10.0, 10.0, 40.0, 20.0]),
        &[
            glyph_at(10.0, 10.0, 10.0, 20.0, true),
            glyph_at(20.0, 10.0, 10.0, 20.0, true),
            glyph_at(30.0, 10.0, 10.0, 20.0, false),
            glyph_at(40.0, 10.0, 10.0, 20.0, true),
        ],
        [0, 0, 0],
    );
    let paint = scene.add_style(paint_row(sel + 1, 0));
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    // text paint ref in rect_flags bits 8..31.
    scene.add_text(0, text_style, (paint + 1) << 8, run_row, [10.0, 10.0, 40.0, 20.0]);
    let output = scene.build().unwrap();
    assert_eq!(output.items.len(), 6, "2 merged selection segments + 4 glyphs");
    let seg0 = &output.items[0];
    let seg1 = &output.items[1];
    assert_eq!(seg0.role, ROLE_CODE_SELECTION);
    assert_eq!(seg1.role, ROLE_CODE_SELECTION);
    assert_eq!(seg0.rect, [10.0, 10.0, 20.0, 20.0]);
    assert_eq!(seg1.rect, [40.0, 10.0, 10.0, 20.0]);
    assert_color(seg0.color, [0.0, 0.0, 1.0, 0.5]);
    assert_eq!(seg0.text_meta, TEXT_META_SELECTION);
    for i in 2..6 {
        assert_eq!(output.items[i].role, ROLE_CODE_GLYPH);
    }
    assert_color(output.items[2].color, [1.0, 1.0, 1.0, 1.0]);
    assert_eq!(output.items[2].text_meta, TEXT_META_SELECTED);
    assert_color(output.items[4].color, [0.2, 0.2, 0.2, 1.0]);
    assert_eq!(output.items[4].text_meta, 0);
    assert_eq!(output.items[5].text_meta, TEXT_META_SELECTED);
}

#[test]
fn selection_default_and_null_records() {
    // No text paint ref -> platform default selection record, no recolor.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 10.0, 10.0, 20.0]),
        &[glyph_at(10.0, 10.0, 10.0, 20.0, true)],
        [0, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 10.0, 10.0, 20.0]);
    let output = scene.build().unwrap();
    assert_eq!(output.items.len(), 2);
    assert_eq!(output.items[0].role, ROLE_CODE_SELECTION);
    assert_color(output.items[0].color, [0.2, 0.45, 0.85, 0.45]);
    assert_color(output.items[1].color, [0.2, 0.2, 0.2, 1.0]);
    assert_eq!(output.items[1].text_meta, TEXT_META_SELECTED);

    // Declared empty selection record (both channels absent) -> no highlight.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let sel = scene.add_style(selection_row(None, None));
    let paint = scene.add_style(paint_row(sel + 1, 0));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 10.0, 10.0, 20.0]),
        &[glyph_at(10.0, 10.0, 10.0, 20.0, true)],
        [0, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, (paint + 1) << 8, run_row, [10.0, 10.0, 10.0, 20.0]);
    let output = scene.build().unwrap();
    assert_eq!(output.items.len(), 1);
    assert_eq!(output.items[0].role, ROLE_CODE_GLYPH);
    assert_eq!(output.items[0].text_meta, TEXT_META_SELECTED);
}

#[test]
fn ellipsis_truncates_prefix_and_appends_descriptor_glyph() {
    // Four glyphs, 10px advance each, right edge fits 2 glyphs + ellipsis.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(
        35.0, Some(10.0), false, Some(2.0), 8.0, 12.0, Some([1.0, 0.0, 0.0, 1.0]), None, None, None,
    ));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 20.0, 40.0, 20.0]),
        &[
            glyph_at(10.0, 20.0, 10.0, 20.0, true),
            glyph_at(20.0, 20.0, 10.0, 20.0, false),
            glyph_at(30.0, 20.0, 10.0, 20.0, true),
            glyph_at(40.0, 20.0, 10.0, 20.0, false),
        ],
        [0, ell + 1, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 40.0, 20.0]);
    let output = scene.build().unwrap();
    // rightEdge 35, advance 10: fitsWith(k) = 10 + penRight(k) + 10 <= 35.01;
    // k=1: penRight(1) = glyphs[1].x - anchor = 20 - 10 = 10 -> fits; k=2: 30 - 10 = 20 -> no.
    // ellipsisX = anchor + penRight(1) = 10 + 10 = 20.
    let glyphs: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    assert_eq!(glyphs.len(), 2, "1 prefix glyph + appended ellipsis");
    assert_eq!(glyphs[1].rect, [20.0, 22.0, 8.0, 12.0], "appended ellipsis rect (y = run y + yRel)");
    assert_color(glyphs[1].color, [1.0, 0.0, 0.0, 1.0]);
    assert_eq!(glyphs[1].texture_ref, Some(2.0));
    assert_eq!(glyphs[1].glyph_uvs, Some([0.0, 0.0, 1.0, 1.0]));
    for g in &glyphs {
        assert_eq!(g.text_meta & TEXT_META_ELLIPSIS, TEXT_META_ELLIPSIS);
    }
    assert_eq!(glyphs[0].text_meta & TEXT_META_SELECTED, TEXT_META_SELECTED);
    assert_eq!(glyphs[1].text_meta & TEXT_META_SELECTED, 0, "ellipsis quad never selected");
    // Selection segment over surviving glyphs: glyph 0 selected only.
    let sel = output.items.iter().find(|it| it.role == ROLE_CODE_SELECTION).unwrap();
    assert_eq!(sel.rect, [10.0, 20.0, 10.0, 20.0]);
}

#[test]
fn ellipsis_already_present_keep_run_and_fallthrough() {
    let glyphs = [
        glyph_at(10.0, 20.0, 10.0, 20.0, false),
        glyph_at(20.0, 20.0, 10.0, 20.0, false),
    ];
    // Last glyph already U+2026, advance 10, penEnd = 10 + penRight(1)(=10) + 10 = 30 <= 40 -> keep run, truncated.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(40.0, Some(10.0), true, None, 8.0, 12.0, None, None, None, None));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(Some([10.0, 20.0, 20.0, 20.0]), &glyphs, [0, ell + 1, 0]);
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 20.0, 20.0]);
    let output = scene.build().unwrap();
    let g: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    assert_eq!(g.len(), 2, "already-present keep-run branch appends nothing");
    for it in &g {
        assert_eq!(it.text_meta & TEXT_META_ELLIPSIS, TEXT_META_ELLIPSIS);
    }
    // No advance (NaN) with already flag -> keep run truncated as well.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(40.0, None, true, None, 8.0, 12.0, None, None, None, None));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(Some([10.0, 20.0, 20.0, 20.0]), &glyphs, [0, ell + 1, 0]);
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 20.0, 20.0]);
    let output = scene.build().unwrap();
    let g: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    assert_eq!(g.len(), 2);
    assert_eq!(g[0].text_meta & TEXT_META_ELLIPSIS, TEXT_META_ELLIPSIS);

    // penEnd > edge -> falls through to normal truncation (append ellipsis).
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(25.0, Some(10.0), true, None, 8.0, 12.0, None, None, None, None));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(Some([10.0, 20.0, 20.0, 20.0]), &glyphs, [0, ell + 1, 0]);
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 20.0, 20.0]);
    let output = scene.build().unwrap();
    let g: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    // rightEdge 25, advance 10: fitsWith(0) = 10 + 0 + 10 <= 25.01; fitsWith(1) = 30 > 25.01 -> prefix 0.
    assert_eq!(g.len(), 1, "0 prefix glyphs + appended ellipsis");
    assert_eq!(g[0].rect, [10.0, 20.0, 8.0, 12.0], "ellipsisX = anchor + penRight(0); no yRel -> first glyph y");
}

#[test]
fn ellipsis_no_overflow_and_nothing_fits() {
    // Right edge far past the run -> untouched, no ellipsis meta.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(200.0, Some(10.0), false, None, 8.0, 12.0, None, None, None, None));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 20.0, 20.0, 20.0]),
        &[glyph_at(10.0, 20.0, 10.0, 20.0, false), glyph_at(20.0, 20.0, 10.0, 20.0, false)],
        [0, ell + 1, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 20.0, 20.0]);
    let output = scene.build().unwrap();
    let g: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    assert_eq!(g.len(), 2);
    assert!(g.iter().all(|it| it.text_meta & TEXT_META_ELLIPSIS == 0));

    // Nothing fits (advance 40 > edge): no glyph items, no selection/decoration.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(15.0, Some(40.0), false, None, 8.0, 12.0, None, None, None, None));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 20.0, 20.0, 20.0]),
        &[glyph_at(10.0, 20.0, 10.0, 20.0, true)],
        [0, ell + 1, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 20.0, 20.0]);
    let output = scene.build().unwrap();
    assert!(output.items.is_empty());
}

#[test]
fn ellipsis_pinned_prefix_override() {
    // Natural prefix 2 (edge 35, advance 10), pinned prefix 1.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let ell = scene.add_style(ellipsis_row(35.0, Some(10.0), false, None, 8.0, 12.0, None, None, None, Some(1)));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 20.0, 40.0, 20.0]),
        &[
            glyph_at(10.0, 20.0, 10.0, 20.0, false),
            glyph_at(20.0, 20.0, 10.0, 20.0, false),
            glyph_at(30.0, 20.0, 10.0, 20.0, false),
        ],
        [0, ell + 1, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 20.0, 40.0, 20.0]);
    let output = scene.build().unwrap();
    let g: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    assert_eq!(g.len(), 2, "pinned prefix 1 + appended ellipsis");
    assert_eq!(g[1].rect, [20.0, 20.0, 8.0, 12.0]);
}

#[test]
fn text_gradient_fill_samples_per_glyph_center() {
    // Linear 90deg over frame [0,0,100,20]: t(x) = (x - 50)/100 + 0.5.
    // Stops: 0 -> [1,0,0,1], 1 -> [0,0,1,1]. Glyph centers x = 15 and x = 65.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let grad = scene.add_style(gradient_row(
        false,
        false,
        90.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])],
    ));
    let paint = scene.add_style(paint_row(0, grad + 1));
    let text_style = scene.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 0.0, 70.0, 20.0]),
        &[glyph_at(10.0, 0.0, 10.0, 20.0, false), glyph_at(60.0, 0.0, 10.0, 20.0, false)],
        [0, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, (paint + 1) << 8, run_row, [10.0, 0.0, 70.0, 20.0]);
    let output = scene.build().unwrap();
    let g: Vec<_> = output.items.iter().filter(|it| it.role == ROLE_CODE_GLYPH).collect();
    assert_eq!(g.len(), 2);
    // t(15) = 0.15 -> r=0.85 b=0.15; t(65) = 0.65 -> r=0.35 b=0.65.
    assert!((g[0].color[0] - 0.85).abs() < 1e-6);
    assert!((g[0].color[2] - 0.15).abs() < 1e-6);
    assert!((g[1].color[0] - 0.35).abs() < 1e-6);
    assert!((g[1].color[2] - 0.65).abs() < 1e-6);
    assert_eq!(g[0].color[3], 1.0);
    for it in &g {
        assert_eq!(it.text_meta, TEXT_META_TEXT_GRADIENT);
    }
    // Selection foreground overrides gradient fill color while keeping the flag.
    let mut scene2 = Scene::new();
    let root_style = scene2.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let grad = scene2.add_style(gradient_row(
        false,
        false,
        90.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])],
    ));
    let sel = scene2.add_style(selection_row(Some([0.0, 1.0, 0.0, 0.25]), Some([1.0, 0.0, 1.0, 1.0])));
    let paint = scene2.add_style(paint_row(sel + 1, grad + 1));
    let text_style = scene2.add_style(base_style([0.2, 0.2, 0.2, 1.0]));
    let run_row = scene2.add_run(
        Some([10.0, 0.0, 10.0, 20.0]),
        &[glyph_at(10.0, 0.0, 10.0, 20.0, true)],
        [0, 0, 0],
    );
    scene2.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene2.children.push(1);
    scene2.add_text(0, text_style, (paint + 1) << 8, run_row, [10.0, 0.0, 10.0, 20.0]);
    let output2 = scene2.build().unwrap();
    let glyph = output2.items.iter().find(|it| it.role == ROLE_CODE_GLYPH).unwrap();
    assert_color(glyph.color, [1.0, 0.0, 1.0, 1.0]);
    assert_eq!(glyph.text_meta, TEXT_META_SELECTED | TEXT_META_TEXT_GRADIENT);
}

#[test]
fn text_gradient_radial_and_repeating_sampling() {
    // Radial default farthest-corner over 100x20 frame: rx = 100*sqrt(2), ry = 20*sqrt(2)
    // (JS radialGeometryOf); center (50,10). t at glyph center (50,10) = 0.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let grad = scene.add_style(gradient_row(
        true,
        false,
        0.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 1.0, 1.0, 1.0]), (1.0, [0.0, 0.0, 0.0, 1.0])],
    ));
    let paint = scene.add_style(paint_row(0, grad + 1));
    let text_style = scene.add_style(base_style([0.5, 0.5, 0.5, 1.0]));
    let run_row = scene.add_run(
        Some([40.0, 0.0, 20.0, 20.0]),
        &[glyph_at(40.0, 0.0, 20.0, 20.0, false)],
        [0, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, (paint + 1) << 8, run_row, [40.0, 0.0, 20.0, 20.0]);
    let output = scene.build().unwrap();
    let glyph = output.items.iter().find(|it| it.role == ROLE_CODE_GLYPH).unwrap();
    assert_color(glyph.color, [1.0, 1.0, 1.0, 1.0]);

    // Repeating linear 90deg with period 0.5: t at x=15 is 0.15 -> phase 0.15; stop walk
    // with offsets [0, 0.5] -> 0.3 between white and black -> 0.7 white.
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let grad = scene.add_style(gradient_row(
        false,
        true,
        90.0,
        [0.0, 0.0, 100.0, 20.0],
        &[(0.0, [1.0, 1.0, 1.0, 1.0]), (0.5, [0.0, 0.0, 0.0, 1.0])],
    ));
    let paint = scene.add_style(paint_row(0, grad + 1));
    let text_style = scene.add_style(base_style([0.5, 0.5, 0.5, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 0.0, 10.0, 20.0]),
        &[glyph_at(10.0, 0.0, 10.0, 20.0, false)],
        [0, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, (paint + 1) << 8, run_row, [10.0, 0.0, 10.0, 20.0]);
    let output = scene.build().unwrap();
    let glyph = output.items.iter().find(|it| it.role == ROLE_CODE_GLYPH).unwrap();
    assert!((glyph.color[0] - 0.7).abs() < 1e-6, "got {:?}", glyph.color);
}

#[test]
fn s2c_protocol_negatives_fail_closed() {
    // Text node rect_flags bits 1..7 must be zero.
    let mut scene = single_run_scene(base_style([1.0; 4]), 0x2, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-node-flags-invalid"));

    // text paint ref out of range / wrong descriptor kind.
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    {
        let idx = scene.nodes.len() - NODE_STRIDE_U32;
        scene.nodes[idx + 7] = 1 | (99 << 8);
    }
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-meta-ref-out-of-range"));
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let deco = scene.add_style(decoration_row(deco_flags(1, DECO_STYLE_SOLID), None, None, None));
    {
        let len = scene.nodes.len();
        scene.nodes[len - NODE_STRIDE_U32 + 7] = 1 | ((deco + 1) << 8);
    }
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-meta-record-invalid"));

    // run word 15 reserved nonzero.
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 7], [10.0, 10.0, 10.0, 20.0]);
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("run-meta-reserved-nonzero"));
    let _ = &mut scene;

    // glyph flags high bits.
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    scene.glyphs[12] |= 0x8;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("glyph-flags-invalid"));

    // decoration record style code 7 / reserved word nonzero / non-finite thickness.
    let mut bad = decoration_row(deco_flags(1, DECO_STYLE_SOLID), None, None, None);
    bad[1] |= 5 << 4;
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let d = scene.add_style(bad);
    let len = scene.runs.len() - RUN_STRIDE_U32;
    scene.runs[len + 13] = d + 1;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-meta-record-invalid"));
    let mut bad = decoration_row(deco_flags(1, DECO_STYLE_SOLID), None, None, None);
    bad[10] = 1;
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let d = scene.add_style(bad);
    let len = scene.runs.len() - RUN_STRIDE_U32;
    scene.runs[len + 13] = d + 1;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-meta-record-invalid"));

    // selection record non-finite color.
    let mut bad = selection_row(Some([0.0, 0.0, 1.0, 0.5]), None);
    bad[2] = f32w(f32::NAN);
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let sel = scene.add_style(bad);
    let paint = scene.add_style(paint_row(sel + 1, 0));
    let len = scene.nodes.len() - NODE_STRIDE_U32;
    scene.nodes[len + 7] = 1 | ((paint + 1) << 8);
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-meta-record-invalid"));

    // ellipsis invalid advance (0 without already flag), reserved word, bad edge, pinned > len.
    let mut bad = ellipsis_row(35.0, Some(0.0), false, None, 8.0, 12.0, None, None, None, None);
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let e = scene.add_style(std::mem::take(&mut bad));
    let len = scene.runs.len() - RUN_STRIDE_U32;
    scene.runs[len + 14] = e + 1;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("ellipsis-record-invalid"));
    let mut bad = ellipsis_row(35.0, Some(10.0), false, None, 8.0, 12.0, None, None, None, None);
    bad[30] = 1;
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let e = scene.add_style(bad);
    let len = scene.runs.len() - RUN_STRIDE_U32;
    scene.runs[len + 14] = e + 1;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("ellipsis-record-invalid"));
    // pinned prefix > glyph count.
    let bad = ellipsis_row(25.0, Some(10.0), false, None, 8.0, 12.0, None, None, None, Some(5));
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false), glyph_at(20.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 20.0, 20.0]);
    let e = scene.add_style(bad);
    let len = scene.runs.len() - RUN_STRIDE_U32;
    scene.runs[len + 14] = e + 1;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("ellipsis-record-invalid"));
    // ellipsis without run rect flag bit2.
    let bad = ellipsis_row(35.0, Some(10.0), false, None, 8.0, 12.0, None, None, None, None);
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 10.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 10.0, 10.0, 20.0]);
    let e = scene.add_style(bad);
    let len = scene.runs.len() - RUN_STRIDE_U32;
    scene.runs[len + 14] = e + 1;
    scene.runs[len + 6] &= !4;
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("ellipsis-run-rect-missing"));

    // text gradient reserved word nonzero / stop limit feature 29.
    let mut bad = gradient_row(false, false, 90.0, [0.0, 0.0, 100.0, 20.0], &[(0.0, [1.0, 0.0, 0.0, 1.0]), (1.0, [0.0, 0.0, 1.0, 1.0])]);
    bad[13] = 1;
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 0.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 0.0, 10.0, 20.0]);
    let g = scene.add_style(bad);
    let paint = scene.add_style(paint_row(0, g + 1));
    let len = scene.nodes.len() - NODE_STRIDE_U32;
    scene.nodes[len + 7] = 1 | ((paint + 1) << 8);
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("text-gradient-record-invalid"));

    // 22 stops fit the 128-word descriptor row (14 + 22 * 5 = 124 words); a
    // 23-stop count exceeds the slice cap and fails closed with feature 29.
    let many: Vec<(f32, [f32; 4])> = (0..22).map(|i| (i as f32 / 21.0, [1.0, 1.0, 1.0, 1.0])).collect();
    let ok_grad = gradient_row(false, false, 90.0, [0.0, 0.0, 100.0, 20.0], &many);
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 0.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 0.0, 10.0, 20.0]);
    let g = scene.add_style(ok_grad);
    let paint = scene.add_style(paint_row(0, g + 1));
    let len = scene.nodes.len() - NODE_STRIDE_U32;
    scene.nodes[len + 7] = 1 | ((paint + 1) << 8);
    assert!(scene.build().is_ok(), "22 stops fit the descriptor row");
    let mut bad = gradient_row(false, false, 90.0, [0.0, 0.0, 100.0, 20.0], &many);
    bad[12] = 23;
    let mut scene = single_run_scene(base_style([1.0; 4]), 0, &[glyph_at(10.0, 0.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 0.0, 10.0, 20.0]);
    let g = scene.add_style(bad);
    let paint = scene.add_style(paint_row(0, g + 1));
    let len = scene.nodes.len() - NODE_STRIDE_U32;
    scene.nodes[len + 7] = 1 | ((paint + 1) << 8);
    // node_id of the text node is 2.
    assert_eq!(
        scene.build().unwrap_err(),
        PlanError::Unsupported {
            feature: FEATURE_TEXT_GRADIENT_STOPS,
            node: 2
        }
    );

    // Empty gradient record (0 stops) behaves as no gradient.
    let empty = gradient_row(false, false, 90.0, [0.0, 0.0, 100.0, 20.0], &[]);
    let mut scene = single_run_scene(base_style([0.1, 0.1, 0.1, 1.0]), 0, &[glyph_at(10.0, 0.0, 10.0, 20.0, false)], [0, 0, 0], [10.0, 0.0, 10.0, 20.0]);
    let g = scene.add_style(empty);
    let paint = scene.add_style(paint_row(0, g + 1));
    let len = scene.nodes.len() - NODE_STRIDE_U32;
    scene.nodes[len + 7] = 1 | ((paint + 1) << 8);
    let output = scene.build().unwrap();
    assert_color(output.items[0].color, [0.1, 0.1, 0.1, 1.0]);
    assert_eq!(output.items[0].text_meta, 0);
}

#[test]
fn pseudo_run_meta_words_must_be_zero() {
    // Pseudo node with content runs carrying nonzero run meta words fails closed.
    use kernel::{
        NODE_KIND_PSEUDO, PSEUDO_CODE_BEFORE, PSEUDO_FLAG_CODE_SHIFT, PSEUDO_FLAG_CONTENT,
    };
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let pseudo_style = scene.add_style(base_style([1.0, 1.0, 1.0, 1.0]));
    let run_row = scene.add_run(Some([0.0, 0.0, 10.0, 20.0]), &[glyph_at(0.0, 0.0, 10.0, 20.0, false)], [1, 0, 0]);
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    let mut prow = [0u32; NODE_STRIDE_U32];
    prow[0] = 0;
    prow[3] = 1;
    prow[4] = pseudo_style;
    prow[5] = run_row;
    prow[6] = NODE_KIND_PSEUDO;
    prow[7] = 1 | (PSEUDO_CODE_BEFORE << PSEUDO_FLAG_CODE_SHIFT) | PSEUDO_FLAG_CONTENT;
    for i in 0..4 {
        prow[8 + i] = f32w([0.0, 0.0, 20.0, 20.0][i]);
    }
    scene.nodes.extend_from_slice(&prow);
    assert_eq!(scene.build().unwrap_err(), PlanError::Protocol("pseudo-run-meta-invalid"));
}

#[test]
fn no_s2c_features_keeps_item_meta_words_zero() {
    let scene = single_run_scene(
        base_style([1.0, 1.0, 1.0, 1.0]),
        0,
        &[glyph_at(10.0, 10.0, 10.0, 20.0, false)],
        [0, 0, 0],
        [10.0, 10.0, 10.0, 20.0],
    );
    let output = scene.build().unwrap();
    assert_eq!(output.items.len(), 1);
    let rows = item_rows(&output);
    assert_eq!(rows[0][ITEM_OFF_TEXT_META], 0.0);
    assert_eq!(rows[0][ITEM_OFF_TEXT_META2], 0.0);
    assert_eq!(output.items[0].role, ROLE_CODE_GLYPH);
}

#[test]
fn glyph_flags_validate_on_dropped_glyph_rows_too() {
    let mut scene = Scene::new();
    let root_style = scene.add_style(base_style([0.0, 0.0, 0.0, 1.0]));
    let text_style = scene.add_style(base_style([1.0, 1.0, 1.0, 1.0]));
    let run_row = scene.add_run(
        Some([10.0, 10.0, 10.0, 20.0]),
        &[glyph_at(10.0, 10.0, 10.0, 20.0, false)],
        [0, 0, 0],
    );
    scene.add_root(root_style, 1, [0.0, 0.0, 200.0, 100.0]);
    scene.children.push(1);
    scene.add_text(0, text_style, 0, run_row, [10.0, 10.0, 10.0, 20.0]);
    // Zero the glyph rect (would be dropped by normalizeGlyph) and set an
    // unknown flag bit: the kernel still rejects the hostile row fail-closed.
    for i in 0..4 {
        scene.glyphs[i] = 0;
    }
    scene.glyphs[12] |= 0x8;
    assert_eq!(
        scene.build().unwrap_err(),
        PlanError::Protocol("glyph-flags-invalid")
    );
}
