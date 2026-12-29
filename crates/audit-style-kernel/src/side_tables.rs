//! StyleRecord v2 typed side tables (PoC subset).
//!
//! Rows mirror the raw row objects the JS emitter (`style-record-v2-emit.mjs`)
//! interns through `addSideRowRuntime`: identical fields, identical numeric
//! values (f64 as computed by JS), identical 1-based row ids and insertion
//! order. Rows are canonicalised by exact field equality (matching the JS
//! canonical JSON key). `SST1` is the prototype binary dump used by the Node
//! parity test to compare Rust rows against the JS emitter's raw tables.
//!
//! Implemented tables: gradients (linear / radial / conic and their repeating
//! forms), shadows, transforms (incl. rotate/skew), clipShapes, filters,
//! backdropFilters, backgroundLayers (incl. 3/4-value edge-offset positions),
//! animations (animation + transition entries), textExtras, tableStyles,
//! images. `gridTracks` stays empty in this slice (documented in the crate
//! README; nodes needing it report a typed row error).

pub const SST1_MAGIC: [u8; 4] = *b"SST1";
pub const SST1_VERSION: u32 = 1;
pub const SIDE_TABLE_COUNT: usize = 12;

#[derive(Debug, Clone, PartialEq)]
pub struct SideLength {
    pub value: f64,
    pub unit: u32,
    pub px_term: Option<f64>,
}

impl SideLength {
    pub fn unset() -> Self {
        Self { value: 0.0, unit: 0, px_term: None }
    }
    pub fn new(value: f64, unit: u32) -> Self {
        Self {
            value: if value == 0.0 { 0.0 } else { value },
            unit,
            px_term: None,
        }
    }
    pub fn with_px_term(value: f64, unit: u32, px_term: Option<f64>) -> Self {
        Self {
            value: if value == 0.0 { 0.0 } else { value },
            unit,
            px_term,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct AxisPos {
    pub kind: u32,
    pub keyword: u32,
    pub unit: u32,
    pub value: f64,
    pub px_term: Option<f64>,
}

impl AxisPos {
    pub fn unset() -> Self {
        Self {
            kind: 0,
            keyword: 0,
            unit: 0,
            value: 0.0,
            px_term: None,
        }
    }
    pub fn from_length(len: SideLength) -> Self {
        Self {
            kind: 2,
            keyword: 0,
            unit: len.unit,
            value: len.value,
            px_term: len.px_term,
        }
    }
    pub fn keyword(code: u32) -> Self {
        Self {
            kind: 1,
            keyword: code,
            unit: 0,
            value: 0.0,
            px_term: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct GradientStopRow {
    pub offset: SideLength,
    pub color: [f64; 4],
}

#[derive(Debug, Clone, PartialEq)]
pub struct GradientRow {
    pub kind: u32,
    pub angle_value: f64,
    pub angle_unit: u32,
    pub center_x: SideLength,
    pub center_y: SideLength,
    pub end_x: SideLength,
    pub end_y: SideLength,
    pub shape: u32,
    pub size_kind: u32,
    pub size_x: SideLength,
    pub size_y: SideLength,
    pub stops: Vec<GradientStopRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ShadowLayerRow {
    pub offset_x: f64,
    pub offset_y: f64,
    pub blur: f64,
    pub spread: f64,
    pub color: [f64; 4],
    pub inset: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ShadowsRow {
    pub target: u32,
    pub box_layers: u32,
    pub text_layers: u32,
    pub layers: Vec<ShadowLayerRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TransformRow {
    pub matrix: [f64; 6],
    pub origin_x: SideLength,
    pub origin_y: SideLength,
    pub origin_z: SideLength,
    pub translate_percent_x: f64,
    pub translate_percent_y: f64,
    pub translate_percent_cross_x: f64,
    pub translate_percent_cross_y: f64,
    pub perspective: SideLength,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClipShapeRow {
    pub kind: u32,
    pub fill_rule: u32,
    pub points: Vec<(SideLength, SideLength)>,
    pub inset_top: SideLength,
    pub inset_right: SideLength,
    pub inset_bottom: SideLength,
    pub inset_left: SideLength,
    pub round_horizontal: Vec<SideLength>,
    pub round_vertical: Vec<SideLength>,
    pub radius: AxisPos,
    pub radius_x: AxisPos,
    pub radius_y: AxisPos,
    pub position_x: AxisPos,
    pub position_y: AxisPos,
    pub ref_box_x: f64,
    pub ref_box_y: f64,
    pub ref_box_w: f64,
    pub ref_box_h: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FilterStepRow {
    pub kind: u32,
    pub value: f64,
    pub resource_id: u32,
    pub shadow_ref: u32,
    pub offset_x: f64,
    pub offset_y: f64,
    pub blur: f64,
    pub color: [f64; 4],
}

#[derive(Debug, Clone, PartialEq)]
pub struct FiltersRow {
    pub steps: Vec<FilterStepRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BgLayerRow {
    pub kind: u32,
    pub color: [f64; 4],
    pub gradient_ref: u32,
    pub image_ref: u32,
    pub size_kind: u32,
    pub size_x: SideLength,
    pub size_y: SideLength,
    pub position_x: AxisPos,
    pub position_y: AxisPos,
    pub repeat_x: u32,
    pub repeat_y: u32,
    pub clip: u32,
    pub origin: u32,
    pub attachment: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BackgroundLayersRow {
    pub layers: Vec<BgLayerRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TextExtrasRow {
    pub has_text_stroke: bool,
    pub text_stroke_width: f64,
    pub text_stroke_color: [f64; 4],
    pub has_text_fill_color: bool,
    pub text_fill_color: [f64; 4],
    pub font_variant_numeric_mask: u32,
    pub font_family_id: u32,
    pub font_style: u32,
    pub white_space: u32,
    pub word_break: u32,
    pub overflow_wrap: u32,
    pub flex_basis_kind: u32,
    pub flex_basis_value: f64,
    pub flex_basis_px_term: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TableStylesRow {
    pub table_layout: u32,
    pub border_collapse: u32,
    pub border_spacing_x: SideLength,
    pub border_spacing_y: SideLength,
    pub border_spacing_count: u32,
    pub caption_side: u32,
    pub empty_cells: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ImagesRow {
    pub resource_id: u32,
    pub intrinsic_width: f64,
    pub intrinsic_height: f64,
    pub object_fit: u32,
    pub object_position_x: AxisPos,
    pub object_position_y: AxisPos,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnimationEntryRow {
    pub entry_kind: u32,
    pub keyframes_ref: u32,
    pub property_id: u32,
    pub duration: f64,
    pub delay: f64,
    pub easing_kind: u32,
    pub easing_keyword: u32,
    pub bezier_x1: f64,
    pub bezier_y1: f64,
    pub bezier_x2: f64,
    pub bezier_y2: f64,
    pub steps_count: u32,
    pub steps_position: u32,
    pub iteration_kind: u32,
    pub iteration_count: f64,
    pub direction: u32,
    pub fill_mode: u32,
    pub play_state: u32,
    pub easing_stops: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnimationsRow {
    pub entries: Vec<AnimationEntryRow>,
}

#[derive(Debug, Clone, Copy)]
pub struct SideTablesSnapshot {
    gradients: usize,
    shadows: usize,
    transforms: usize,
    clip_shapes: usize,
    filters: usize,
    backdrop_filters: usize,
    background_layers: usize,
    animations: usize,
    text_extras: usize,
    table_styles: usize,
    images: usize,
    resources: usize,
    font_families: usize,
    keyframes: usize,
    properties: usize,
}

#[derive(Debug, Clone, Default)]
pub struct SideTables {
    pub gradients: Vec<GradientRow>,
    pub shadows: Vec<ShadowsRow>,
    pub transforms: Vec<TransformRow>,
    pub clip_shapes: Vec<ClipShapeRow>,
    pub filters: Vec<FiltersRow>,
    pub backdrop_filters: Vec<FiltersRow>,
    pub background_layers: Vec<BackgroundLayersRow>,
    pub animations: Vec<AnimationsRow>,
    pub text_extras: Vec<TextExtrasRow>,
    pub table_styles: Vec<TableStylesRow>,
    pub images: Vec<ImagesRow>,
    pub resources: Vec<String>,
    pub font_families: Vec<String>,
    pub keyframes: Vec<String>,
    pub properties: Vec<String>,
}

impl SideTables {
    pub fn intern_gradient(&mut self, row: GradientRow) -> u32 {
        intern_row(&mut self.gradients, row)
    }
    pub fn intern_shadows(&mut self, row: ShadowsRow) -> u32 {
        intern_row(&mut self.shadows, row)
    }
    pub fn intern_transform(&mut self, row: TransformRow) -> u32 {
        intern_row(&mut self.transforms, row)
    }
    pub fn intern_clip_shape(&mut self, row: ClipShapeRow) -> u32 {
        intern_row(&mut self.clip_shapes, row)
    }
    pub fn intern_filters(&mut self, row: FiltersRow) -> u32 {
        intern_row(&mut self.filters, row)
    }
    pub fn intern_backdrop_filters(&mut self, row: FiltersRow) -> u32 {
        intern_row(&mut self.backdrop_filters, row)
    }
    pub fn intern_background_layers(&mut self, row: BackgroundLayersRow) -> u32 {
        intern_row(&mut self.background_layers, row)
    }
    pub fn intern_animations(&mut self, row: AnimationsRow) -> u32 {
        intern_row(&mut self.animations, row)
    }
    pub fn intern_text_extras(&mut self, row: TextExtrasRow) -> u32 {
        intern_row(&mut self.text_extras, row)
    }
    pub fn intern_table_styles(&mut self, row: TableStylesRow) -> u32 {
        intern_row(&mut self.table_styles, row)
    }
    pub fn intern_images(&mut self, row: ImagesRow) -> u32 {
        intern_row(&mut self.images, row)
    }
    pub fn intern_resource(&mut self, value: &str) -> u32 {
        intern_string(&mut self.resources, value)
    }
    pub fn intern_font_family(&mut self, value: &str) -> u32 {
        intern_string(&mut self.font_families, value)
    }
    pub fn intern_keyframes(&mut self, value: &str) -> u32 {
        intern_string(&mut self.keyframes, value)
    }
    pub fn intern_property(&mut self, value: &str) -> u32 {
        intern_string(&mut self.properties, value)
    }
    pub fn row_counts(&self) -> [usize; SIDE_TABLE_COUNT] {
        [
            self.gradients.len(),
            self.shadows.len(),
            self.transforms.len(),
            self.clip_shapes.len(),
            self.filters.len(),
            self.backdrop_filters.len(),
            self.background_layers.len(),
            0,
            self.animations.len(),
            self.text_extras.len(),
            self.table_styles.len(),
            self.images.len(),
        ]
    }

    pub fn snapshot(&self) -> SideTablesSnapshot {
        SideTablesSnapshot {
            gradients: self.gradients.len(),
            shadows: self.shadows.len(),
            transforms: self.transforms.len(),
            clip_shapes: self.clip_shapes.len(),
            filters: self.filters.len(),
            backdrop_filters: self.backdrop_filters.len(),
            background_layers: self.background_layers.len(),
            animations: self.animations.len(),
            text_extras: self.text_extras.len(),
            table_styles: self.table_styles.len(),
            images: self.images.len(),
            resources: self.resources.len(),
            font_families: self.font_families.len(),
            keyframes: self.keyframes.len(),
            properties: self.properties.len(),
        }
    }

    /// Roll back rows interned since `snapshot` (used when a node's emit fails
    /// after partially interning side rows, so no orphan rows leak into SST1).
    pub fn restore(&mut self, snapshot: SideTablesSnapshot) {
        self.gradients.truncate(snapshot.gradients);
        self.shadows.truncate(snapshot.shadows);
        self.transforms.truncate(snapshot.transforms);
        self.clip_shapes.truncate(snapshot.clip_shapes);
        self.filters.truncate(snapshot.filters);
        self.backdrop_filters.truncate(snapshot.backdrop_filters);
        self.background_layers.truncate(snapshot.background_layers);
        self.animations.truncate(snapshot.animations);
        self.text_extras.truncate(snapshot.text_extras);
        self.table_styles.truncate(snapshot.table_styles);
        self.images.truncate(snapshot.images);
        self.resources.truncate(snapshot.resources);
        self.font_families.truncate(snapshot.font_families);
        self.keyframes.truncate(snapshot.keyframes);
        self.properties.truncate(snapshot.properties);
    }
}

fn intern_row<T: PartialEq>(rows: &mut Vec<T>, row: T) -> u32 {
    for (i, existing) in rows.iter().enumerate() {
        if *existing == row {
            return (i + 1) as u32;
        }
    }
    rows.push(row);
    rows.len() as u32
}

fn intern_string(values: &mut Vec<String>, value: &str) -> u32 {
    for (i, existing) in values.iter().enumerate() {
        if existing == value {
            return (i + 1) as u32;
        }
    }
    values.push(value.to_string());
    values.len() as u32
}

fn norm_f64(v: f64) -> f64 {
    if v == 0.0 {
        0.0
    } else {
        v
    }
}

struct Sink {
    out: Vec<u8>,
}

impl Sink {
    fn new() -> Self {
        Self { out: Vec::new() }
    }
    fn u8(&mut self, v: u8) {
        self.out.push(v);
    }
    fn u32(&mut self, v: u32) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }
    fn f64(&mut self, v: f64) {
        self.out.extend_from_slice(&norm_f64(v).to_le_bytes());
    }
    fn color(&mut self, c: [f64; 4]) {
        for v in c {
            self.f64(v);
        }
    }
    fn length(&mut self, l: &SideLength) {
        self.f64(l.value);
        self.u32(l.unit);
        match l.px_term {
            Some(v) => {
                self.u8(1);
                self.f64(v);
            }
            None => self.u8(0),
        }
    }
    fn axis(&mut self, a: &AxisPos) {
        self.u32(a.kind);
        self.u32(a.keyword);
        self.u32(a.unit);
        self.f64(a.value);
        match a.px_term {
            Some(v) => {
                self.u8(1);
                self.f64(v);
            }
            None => self.u8(0),
        }
    }
}

/// Serialize all side tables in SIDE_TABLE_KIND order as SST1 bytes.
pub fn serialize_side_tables(tables: &SideTables) -> Vec<u8> {
    let mut s = Sink::new();
    s.out.extend_from_slice(&SST1_MAGIC);
    s.u32(SST1_VERSION);
    s.u32(SIDE_TABLE_COUNT as u32);
    // gradients (0)
    s.u32(tables.gradients.len() as u32);
    for row in &tables.gradients {
        s.u32(row.kind);
        s.f64(row.angle_value);
        s.u32(row.angle_unit);
        s.length(&row.center_x);
        s.length(&row.center_y);
        s.length(&row.end_x);
        s.length(&row.end_y);
        s.u32(row.shape);
        s.u32(row.size_kind);
        s.length(&row.size_x);
        s.length(&row.size_y);
        s.u32(row.stops.len() as u32);
        for stop in &row.stops {
            s.length(&stop.offset);
            s.color(stop.color);
        }
    }
    // shadows (1)
    s.u32(tables.shadows.len() as u32);
    for row in &tables.shadows {
        s.u32(row.target);
        s.u32(row.box_layers);
        s.u32(row.text_layers);
        s.u32(row.layers.len() as u32);
        for layer in &row.layers {
            s.f64(layer.offset_x);
            s.f64(layer.offset_y);
            s.f64(layer.blur);
            s.f64(layer.spread);
            s.color(layer.color);
            s.u8(if layer.inset { 1 } else { 0 });
        }
    }
    // transforms (2)
    s.u32(tables.transforms.len() as u32);
    for row in &tables.transforms {
        for v in row.matrix {
            s.f64(v);
        }
        s.length(&row.origin_x);
        s.length(&row.origin_y);
        s.length(&row.origin_z);
        s.f64(row.translate_percent_x);
        s.f64(row.translate_percent_y);
        s.f64(row.translate_percent_cross_x);
        s.f64(row.translate_percent_cross_y);
        s.length(&row.perspective);
    }
    // clipShapes (3)
    s.u32(tables.clip_shapes.len() as u32);
    for row in &tables.clip_shapes {
        s.u32(row.kind);
        s.u32(row.fill_rule);
        s.u32(row.points.len() as u32);
        for (x, y) in &row.points {
            s.length(x);
            s.length(y);
        }
        s.length(&row.inset_top);
        s.length(&row.inset_right);
        s.length(&row.inset_bottom);
        s.length(&row.inset_left);
        s.u32(row.round_horizontal.len() as u32);
        for l in &row.round_horizontal {
            s.length(l);
        }
        s.u32(row.round_vertical.len() as u32);
        for l in &row.round_vertical {
            s.length(l);
        }
        s.axis(&row.radius);
        s.axis(&row.radius_x);
        s.axis(&row.radius_y);
        s.axis(&row.position_x);
        s.axis(&row.position_y);
        s.f64(row.ref_box_x);
        s.f64(row.ref_box_y);
        s.f64(row.ref_box_w);
        s.f64(row.ref_box_h);
    }
    // filters (4), backdropFilters (5)
    for table in [&tables.filters, &tables.backdrop_filters] {
        s.u32(table.len() as u32);
        for row in table {
            s.u32(row.steps.len() as u32);
            for step in &row.steps {
                s.u32(step.kind);
                s.f64(step.value);
                s.u32(step.resource_id);
                s.u32(step.shadow_ref);
                s.f64(step.offset_x);
                s.f64(step.offset_y);
                s.f64(step.blur);
                s.color(step.color);
            }
        }
    }
    // backgroundLayers (6)
    s.u32(tables.background_layers.len() as u32);
    for row in &tables.background_layers {
        s.u32(row.layers.len() as u32);
        for layer in &row.layers {
            s.u32(layer.kind);
            s.color(layer.color);
            s.u32(layer.gradient_ref);
            s.u32(layer.image_ref);
            s.u32(layer.size_kind);
            s.length(&layer.size_x);
            s.length(&layer.size_y);
            s.axis(&layer.position_x);
            s.axis(&layer.position_y);
            s.u32(layer.repeat_x);
            s.u32(layer.repeat_y);
            s.u32(layer.clip);
            s.u32(layer.origin);
            s.u32(layer.attachment);
        }
    }
    // gridTracks (7): empty in this slice
    s.u32(0);
    // animations (8)
    s.u32(tables.animations.len() as u32);
    for row in &tables.animations {
        s.u32(row.entries.len() as u32);
        for e in &row.entries {
            s.u32(e.entry_kind);
            s.u32(e.keyframes_ref);
            s.u32(e.property_id);
            s.f64(e.duration);
            s.f64(e.delay);
            s.u32(e.easing_kind);
            s.u32(e.easing_keyword);
            s.f64(e.bezier_x1);
            s.f64(e.bezier_y1);
            s.f64(e.bezier_x2);
            s.f64(e.bezier_y2);
            s.u32(e.steps_count);
            s.u32(e.steps_position);
            s.u32(e.iteration_kind);
            s.f64(e.iteration_count);
            s.u32(e.direction);
            s.u32(e.fill_mode);
            s.u32(e.play_state);
            s.u32(e.easing_stops.len() as u32);
            for v in &e.easing_stops {
                s.f64(*v);
            }
        }
    }
    // textExtras (9)
    s.u32(tables.text_extras.len() as u32);
    for row in &tables.text_extras {
        s.u8(if row.has_text_stroke { 1 } else { 0 });
        s.f64(row.text_stroke_width);
        s.color(row.text_stroke_color);
        s.u8(if row.has_text_fill_color { 1 } else { 0 });
        s.color(row.text_fill_color);
        s.u32(row.font_variant_numeric_mask);
        s.u32(row.font_family_id);
        s.u32(row.font_style);
        s.u32(row.white_space);
        s.u32(row.word_break);
        s.u32(row.overflow_wrap);
        s.u32(row.flex_basis_kind);
        if row.flex_basis_kind != 0 {
            s.f64(row.flex_basis_value);
            s.f64(row.flex_basis_px_term);
        }
    }
    // tableStyles (10)
    s.u32(tables.table_styles.len() as u32);
    for row in &tables.table_styles {
        s.u32(row.table_layout);
        s.u32(row.border_collapse);
        s.length(&row.border_spacing_x);
        s.length(&row.border_spacing_y);
        s.u32(row.border_spacing_count);
        s.u32(row.caption_side);
        s.u32(row.empty_cells);
    }
    // images (11)
    s.u32(tables.images.len() as u32);
    for row in &tables.images {
        s.u32(row.resource_id);
        s.f64(row.intrinsic_width);
        s.f64(row.intrinsic_height);
        s.u32(row.object_fit);
        s.axis(&row.object_position_x);
        s.axis(&row.object_position_y);
    }
    s.out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interns_rows_and_strings_stably() {
        let mut tables = SideTables::default();
        let row = TextExtrasRow {
            has_text_stroke: false,
            text_stroke_width: 0.0,
            text_stroke_color: [0.0; 4],
            has_text_fill_color: false,
            text_fill_color: [0.0; 4],
            font_variant_numeric_mask: 1,
            font_family_id: 0,
            font_style: 1,
            white_space: 1,
            word_break: 1,
            overflow_wrap: 1,
            flex_basis_kind: 0,
            flex_basis_value: 0.0,
            flex_basis_px_term: 0.0,
        };
        let a = tables.intern_text_extras(row.clone());
        let b = tables.intern_text_extras(row.clone());
        assert_eq!(a, 1);
        assert_eq!(b, 1);
        let mut other = row;
        other.font_style = 2;
        assert_eq!(tables.intern_text_extras(other), 2);
        assert_eq!(tables.intern_font_family("Arial"), 1);
        assert_eq!(tables.intern_font_family("Arial"), 1);
        assert_eq!(tables.intern_font_family("Test Font"), 2);
        assert_eq!(tables.intern_resource("https://x/a.png"), 1);
    }

    #[test]
    fn serializes_deterministically() {
        let mut tables = SideTables::default();
        tables.intern_gradient(GradientRow {
            kind: 1,
            angle_value: 90.0,
            angle_unit: 1,
            center_x: SideLength::unset(),
            center_y: SideLength::unset(),
            end_x: SideLength::unset(),
            end_y: SideLength::unset(),
            shape: 0,
            size_kind: 0,
            size_x: SideLength::unset(),
            size_y: SideLength::unset(),
            stops: vec![
                GradientStopRow {
                    offset: SideLength::new(0.0, 2),
                    color: [1.0, 0.0, 0.0, 1.0],
                },
                GradientStopRow {
                    offset: SideLength::new(100.0, 2),
                    color: [0.0, 1.0, 0.0, 1.0],
                },
            ],
        });
        let a = serialize_side_tables(&tables);
        let b = serialize_side_tables(&tables);
        assert_eq!(a, b);
        assert_eq!(&a[..4], &SST1_MAGIC);
    }

    #[test]
    fn snapshot_and_restore_roll_back_interning() {
        let mut tables = SideTables::default();
        let row = TextExtrasRow {
            has_text_stroke: false,
            text_stroke_width: 0.0,
            text_stroke_color: [0.0; 4],
            has_text_fill_color: false,
            text_fill_color: [0.0; 4],
            font_variant_numeric_mask: 1,
            font_family_id: 0,
            font_style: 1,
            white_space: 1,
            word_break: 1,
            overflow_wrap: 1,
            flex_basis_kind: 0,
            flex_basis_value: 0.0,
            flex_basis_px_term: 0.0,
        };
        assert_eq!(tables.intern_text_extras(row.clone()), 1);
        assert_eq!(tables.intern_resource("https://x/a.png"), 1);
        let snap = tables.snapshot();
        let mut other = row;
        other.font_style = 2;
        assert_eq!(tables.intern_text_extras(other), 2);
        assert_eq!(tables.intern_resource("https://x/b.png"), 2);
        tables.restore(snap);
        assert_eq!(tables.text_extras.len(), 1);
        assert_eq!(tables.resources.len(), 1);
        // interning after restore reuses ids deterministically
        assert_eq!(tables.intern_resource("https://x/b.png"), 2);
    }
}
