//! StyleRecord v2 typed side tables (PoC subset).
//!
//! Rows mirror the raw row objects the JS emitter (`style-record-v2-emit.mjs`)
//! interns through `addSideRowRuntime`: identical fields, identical numeric
//! values (f64 as computed by JS), identical 1-based row ids and insertion
//! order. Rows are canonicalised by exact field equality (matching the JS
//! canonical JSON key). `SST1` (version 2) is the prototype binary dump used
//! by the Node parity test to compare Rust rows against the JS emitter's raw
//! tables; it serializes the 12 tables followed by the four string intern
//! pools (resources, fontFamilies, keyframes, properties) in deterministic
//! insertion order. `decode_side_tables` mirrors the serializer and fails
//! closed on magic/version/table/pool/flag/truncation/trailing mismatches.
//!
//! Implemented tables: gradients (linear / radial / conic and their repeating
//! forms), shadows, transforms (incl. rotate/skew), clipShapes, filters,
//! backdropFilters, backgroundLayers (incl. 3/4-value edge-offset positions),
//! gridTracks (template/auto track lists, grid-line placements, autoFlow,
//! extension flags; M236), animations (animation + transition entries),
//! textExtras, tableStyles, images.
//!
//! SST1 v2 trailer: the four legacy pools (`resources`, `fontFamilies`,
//! `keyframes`, `properties`) stay byte-identical for dumps whose
//! `grid_line_names` pool is empty; when named grid lines exist an optional
//! fifth pool (`gridLineNames`) is appended and the pool count is 5. The
//! decoder accepts both 4 and 5.

pub const SST1_MAGIC: [u8; 4] = *b"SST1";
pub const SST1_VERSION: u32 = 2;
pub const SIDE_TABLE_COUNT: usize = 12;
/// String intern pools appended after the 12 side tables, in fixed order:
/// resources, fontFamilies, keyframes, properties. Ids are 1-based indexes
/// into the corresponding pool (`0` means none).
pub const SST1_STRING_POOL_COUNT: u32 = 4;
/// Optional fifth string pool index for named grid lines (M236): written only
/// when `SideTables::grid_line_names` is non-empty so legacy 4-pool dumps keep
/// their exact byte layout.
pub const SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES: u32 = 5;
/// Maximum UTF-16 code units per serialized string pool entry (matches AST1).
pub const SST1_MAX_STRING_UNITS: usize = 0x3fffffff;
const SST1_POOL_MIN_BYTES: usize = 4;
const SST1_GRADIENT_MIN_BYTES: usize = 106;
const SST1_SHADOW_ROW_MIN_BYTES: usize = 16;
const SST1_SHADOW_LAYER_MIN_BYTES: usize = 65;
const SST1_TRANSFORM_MIN_BYTES: usize = 132;
const SST1_CLIP_MIN_BYTES: usize = 209;
const SST1_FILTER_STEP_MIN_BYTES: usize = 76;
const SST1_BG_LAYER_MIN_BYTES: usize = 136;
const SST1_ANIMATION_ENTRY_MIN_BYTES: usize = 104;
const SST1_TEXT_EXTRAS_MIN_BYTES: usize = 102;
const SST1_TABLE_STYLE_MIN_BYTES: usize = 46;
const SST1_IMAGE_MIN_BYTES: usize = 66;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sst1Error {
    Truncated,
    BadMagic,
    BadVersion,
    BadTableCount,
    BadPoolCount,
    BadFlag,
    TrailingBytes,
}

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
pub struct GridTrackNode {
    pub kind: u32,
    pub unit: u32,
    pub value: f64,
    pub px_term: Option<f64>,
    pub count_kind: u32,
    pub count: u32,
    pub min: Option<Box<GridTrackNode>>,
    pub max: Option<Box<GridTrackNode>>,
    pub fit_value: Option<Box<GridTrackNode>>,
    pub tracks: Vec<GridTrackNode>,
    pub name_ids: Vec<u32>,
}

impl GridTrackNode {
    pub fn simple(kind: u32) -> Self {
        Self {
            kind,
            unit: 0,
            value: 0.0,
            px_term: None,
            count_kind: 0,
            count: 0,
            min: None,
            max: None,
            fit_value: None,
            tracks: Vec::new(),
            name_ids: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GridLineRow {
    pub kind: u32,
    pub value: u32,
    pub name: u32,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct GridTracksRow {
    pub axis: u32,
    pub tracks: Vec<GridTrackNode>,
    pub column_tracks: Vec<GridTrackNode>,
    pub row_tracks: Vec<GridTrackNode>,
    pub auto_flow: u32,
    pub column_start: GridLineRow,
    pub column_end: GridLineRow,
    pub row_start: GridLineRow,
    pub row_end: GridLineRow,
    pub grid_flags: u32,
    pub auto_columns: Vec<GridTrackNode>,
    pub auto_rows: Vec<GridTrackNode>,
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
    /// M674: non-uniform four-side border RGBA (f64 0..1, top/right/bottom/
    /// left). Not serialized in SST1; mapped only into the UST1 textExtras
    /// fieldMask bit1 payload by `ust1.rs`.
    pub border_colors: Option<[[f64; 4]; 4]>,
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
    grid_tracks: usize,
    animations: usize,
    text_extras: usize,
    table_styles: usize,
    images: usize,
    resources: usize,
    font_families: usize,
    keyframes: usize,
    properties: usize,
    grid_line_names: usize,
}

#[derive(Debug, Clone, Default)]
struct TableIndex {
    buckets: std::collections::HashMap<u64, Vec<u32>>,
    indexed_len: usize,
}

#[derive(Debug, Clone, Default)]
struct InternIndex {
    gradients: TableIndex,
    shadows: TableIndex,
    transforms: TableIndex,
    clip_shapes: TableIndex,
    filters: TableIndex,
    backdrop_filters: TableIndex,
    background_layers: TableIndex,
    grid_tracks: TableIndex,
    animations: TableIndex,
    text_extras: TableIndex,
    table_styles: TableIndex,
    images: TableIndex,
    resources: TableIndex,
    font_families: TableIndex,
    keyframes: TableIndex,
    properties: TableIndex,
    grid_line_names: TableIndex,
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
    pub grid_tracks: Vec<GridTracksRow>,
    pub animations: Vec<AnimationsRow>,
    pub text_extras: Vec<TextExtrasRow>,
    pub table_styles: Vec<TableStylesRow>,
    pub images: Vec<ImagesRow>,
    pub resources: Vec<String>,
    pub font_families: Vec<String>,
    pub keyframes: Vec<String>,
    pub properties: Vec<String>,
    pub grid_line_names: Vec<String>,
    index: InternIndex,
}

impl PartialEq for SideTables {
    fn eq(&self, other: &Self) -> bool {
        self.gradients == other.gradients
            && self.shadows == other.shadows
            && self.transforms == other.transforms
            && self.clip_shapes == other.clip_shapes
            && self.filters == other.filters
            && self.backdrop_filters == other.backdrop_filters
            && self.background_layers == other.background_layers
            && self.grid_tracks == other.grid_tracks
            && self.animations == other.animations
            && self.text_extras == other.text_extras
            && self.table_styles == other.table_styles
            && self.images == other.images
            && self.resources == other.resources
            && self.font_families == other.font_families
            && self.keyframes == other.keyframes
            && self.properties == other.properties
            && self.grid_line_names == other.grid_line_names
    }
}

impl SideTables {
    pub fn intern_gradient(&mut self, row: GradientRow) -> u32 {
        intern_row(&mut self.gradients, &mut self.index.gradients, row)
    }
    pub fn intern_shadows(&mut self, row: ShadowsRow) -> u32 {
        intern_row(&mut self.shadows, &mut self.index.shadows, row)
    }
    pub fn intern_transform(&mut self, row: TransformRow) -> u32 {
        intern_row(&mut self.transforms, &mut self.index.transforms, row)
    }
    pub fn intern_clip_shape(&mut self, row: ClipShapeRow) -> u32 {
        intern_row(&mut self.clip_shapes, &mut self.index.clip_shapes, row)
    }
    pub fn intern_filters(&mut self, row: FiltersRow) -> u32 {
        intern_row(&mut self.filters, &mut self.index.filters, row)
    }
    pub fn intern_backdrop_filters(&mut self, row: FiltersRow) -> u32 {
        intern_row(&mut self.backdrop_filters, &mut self.index.backdrop_filters, row)
    }
    pub fn intern_background_layers(&mut self, row: BackgroundLayersRow) -> u32 {
        intern_row(&mut self.background_layers, &mut self.index.background_layers, row)
    }
    pub fn intern_grid_tracks(&mut self, row: GridTracksRow) -> u32 {
        intern_row(&mut self.grid_tracks, &mut self.index.grid_tracks, row)
    }
    pub fn intern_animations(&mut self, row: AnimationsRow) -> u32 {
        intern_row(&mut self.animations, &mut self.index.animations, row)
    }
    pub fn intern_text_extras(&mut self, row: TextExtrasRow) -> u32 {
        intern_row(&mut self.text_extras, &mut self.index.text_extras, row)
    }
    pub fn intern_table_styles(&mut self, row: TableStylesRow) -> u32 {
        intern_row(&mut self.table_styles, &mut self.index.table_styles, row)
    }
    pub fn intern_images(&mut self, row: ImagesRow) -> u32 {
        intern_row(&mut self.images, &mut self.index.images, row)
    }
    pub fn intern_resource(&mut self, value: &str) -> u32 {
        intern_string(&mut self.resources, &mut self.index.resources, value)
    }
    pub fn intern_font_family(&mut self, value: &str) -> u32 {
        intern_string(&mut self.font_families, &mut self.index.font_families, value)
    }
    pub fn intern_keyframes(&mut self, value: &str) -> u32 {
        intern_string(&mut self.keyframes, &mut self.index.keyframes, value)
    }
    pub fn intern_property(&mut self, value: &str) -> u32 {
        intern_string(&mut self.properties, &mut self.index.properties, value)
    }
    pub fn intern_grid_line_name(&mut self, value: &str) -> u32 {
        intern_string(&mut self.grid_line_names, &mut self.index.grid_line_names, value)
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
            self.grid_tracks.len(),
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
            grid_tracks: self.grid_tracks.len(),
            animations: self.animations.len(),
            text_extras: self.text_extras.len(),
            table_styles: self.table_styles.len(),
            images: self.images.len(),
            resources: self.resources.len(),
            font_families: self.font_families.len(),
            keyframes: self.keyframes.len(),
            properties: self.properties.len(),
            grid_line_names: self.grid_line_names.len(),
        }
    }

    /// Roll back rows interned since `snapshot` (used when a node's emit fails
    /// after partially interning side rows, so no orphan rows leak into the
    /// side-table stream).
    pub fn restore(&mut self, snapshot: SideTablesSnapshot) {
        self.gradients.truncate(snapshot.gradients);
        self.shadows.truncate(snapshot.shadows);
        self.transforms.truncate(snapshot.transforms);
        self.clip_shapes.truncate(snapshot.clip_shapes);
        self.filters.truncate(snapshot.filters);
        self.backdrop_filters.truncate(snapshot.backdrop_filters);
        self.background_layers.truncate(snapshot.background_layers);
        self.grid_tracks.truncate(snapshot.grid_tracks);
        self.animations.truncate(snapshot.animations);
        self.text_extras.truncate(snapshot.text_extras);
        self.table_styles.truncate(snapshot.table_styles);
        self.images.truncate(snapshot.images);
        self.resources.truncate(snapshot.resources);
        self.font_families.truncate(snapshot.font_families);
        self.keyframes.truncate(snapshot.keyframes);
        self.properties.truncate(snapshot.properties);
        self.grid_line_names.truncate(snapshot.grid_line_names);
        self.index = InternIndex::default();
    }
}

fn sync_row_index<T: InternHash>(rows: &[T], index: &mut TableIndex) {
    if index.indexed_len > rows.len() {
        index.buckets.clear();
        index.indexed_len = 0;
    }
    if index.indexed_len < rows.len() {
        for i in index.indexed_len..rows.len() {
            let h = rows[i].hash64();
            index.buckets.entry(h).or_default().push((i + 1) as u32);
        }
        index.indexed_len = rows.len();
    }
}

fn intern_row<T: PartialEq + InternHash>(rows: &mut Vec<T>, index: &mut TableIndex, row: T) -> u32 {
    sync_row_index(rows, index);
    if !(row == row) {
        rows.push(row);
        return rows.len() as u32;
    }
    let h = row.hash64();
    if let Some(bucket) = index.buckets.get(&h) {
        for &id in bucket {
            if rows[(id - 1) as usize] == row {
                return id;
            }
        }
    }
    rows.push(row);
    let id = rows.len() as u32;
    index.buckets.entry(h).or_default().push(id);
    index.indexed_len = rows.len();
    id
}

fn intern_string(values: &mut Vec<String>, index: &mut TableIndex, value: &str) -> u32 {
    if index.indexed_len > values.len() {
        index.buckets.clear();
        index.indexed_len = 0;
    }
    for i in index.indexed_len..values.len() {
        let h = hash_string(&values[i]);
        index.buckets.entry(h).or_default().push((i + 1) as u32);
    }
    index.indexed_len = values.len();

    let h = hash_string(value);
    if let Some(bucket) = index.buckets.get(&h) {
        for &id in bucket {
            if values[(id - 1) as usize] == value {
                return id;
            }
        }
    }
    values.push(value.to_string());
    let id = values.len() as u32;
    index.buckets.entry(h).or_default().push(id);
    index.indexed_len = values.len();
    id
}

struct H64(u64);

impl H64 {
    fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }
    fn bytes(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 ^= u64::from(b);
            self.0 = self.0.wrapping_mul(0x100_0000_01b3);
        }
    }
    fn u8(&mut self, v: u8) {
        self.bytes(&[v]);
    }
    fn u32(&mut self, v: u32) {
        self.bytes(&v.to_le_bytes());
    }
    fn u64(&mut self, v: u64) {
        self.bytes(&v.to_le_bytes());
    }
    fn bool(&mut self, v: bool) {
        self.u8(u8::from(v));
    }
    fn f64(&mut self, v: f64) {
        self.u64(norm_f64(v).to_bits());
    }
    fn opt_f64(&mut self, v: Option<f64>) {
        match v {
            Some(x) => {
                self.u8(1);
                self.f64(x);
            }
            None => self.u8(0),
        }
    }
    fn str(&mut self, s: &str) {
        self.u64(s.len() as u64);
        self.bytes(s.as_bytes());
    }
    fn f64_slice(&mut self, values: &[f64]) {
        self.u64(values.len() as u64);
        for &v in values {
            self.f64(v);
        }
    }
    fn u32_slice(&mut self, values: &[u32]) {
        self.u64(values.len() as u64);
        for &v in values {
            self.u32(v);
        }
    }
    fn color4(&mut self, c: &[f64; 4]) {
        for &v in c {
            self.f64(v);
        }
    }
    fn length(&mut self, l: &SideLength) {
        self.f64(l.value);
        self.u32(l.unit);
        self.opt_f64(l.px_term);
    }
    fn axis(&mut self, a: &AxisPos) {
        self.u32(a.kind);
        self.u32(a.keyword);
        self.u32(a.unit);
        self.f64(a.value);
        self.opt_f64(a.px_term);
    }
    fn stop(&mut self, s: &GradientStopRow) {
        self.length(&s.offset);
        self.color4(&s.color);
    }
    fn shadow_layer(&mut self, l: &ShadowLayerRow) {
        self.f64(l.offset_x);
        self.f64(l.offset_y);
        self.f64(l.blur);
        self.f64(l.spread);
        self.color4(&l.color);
        self.bool(l.inset);
    }
    fn filter_step(&mut self, s: &FilterStepRow) {
        self.u32(s.kind);
        self.f64(s.value);
        self.u32(s.resource_id);
        self.u32(s.shadow_ref);
        self.f64(s.offset_x);
        self.f64(s.offset_y);
        self.f64(s.blur);
        self.color4(&s.color);
    }
    fn bg_layer(&mut self, l: &BgLayerRow) {
        self.u32(l.kind);
        self.color4(&l.color);
        self.u32(l.gradient_ref);
        self.u32(l.image_ref);
        self.u32(l.size_kind);
        self.length(&l.size_x);
        self.length(&l.size_y);
        self.axis(&l.position_x);
        self.axis(&l.position_y);
        self.u32(l.repeat_x);
        self.u32(l.repeat_y);
        self.u32(l.clip);
        self.u32(l.origin);
        self.u32(l.attachment);
    }
    fn track(&mut self, node: &GridTrackNode) {
        self.u32(node.kind);
        self.u32(node.unit);
        self.f64(node.value);
        self.opt_f64(node.px_term);
        self.u32(node.count_kind);
        self.u32(node.count);
        match &node.min {
            Some(child) => {
                self.u8(1);
                self.track(child);
            }
            None => self.u8(0),
        }
        match &node.max {
            Some(child) => {
                self.u8(1);
                self.track(child);
            }
            None => self.u8(0),
        }
        match &node.fit_value {
            Some(child) => {
                self.u8(1);
                self.track(child);
            }
            None => self.u8(0),
        }
        self.u64(node.tracks.len() as u64);
        for child in &node.tracks {
            self.track(child);
        }
        self.u32_slice(&node.name_ids);
    }
    fn track_list(&mut self, tracks: &[GridTrackNode]) {
        self.u64(tracks.len() as u64);
        for node in tracks {
            self.track(node);
        }
    }
    fn grid_line(&mut self, line: &GridLineRow) {
        self.u32(line.kind);
        self.u32(line.value);
        self.u32(line.name);
    }
    fn animation_entry(&mut self, e: &AnimationEntryRow) {
        self.u32(e.entry_kind);
        self.u32(e.keyframes_ref);
        self.u32(e.property_id);
        self.f64(e.duration);
        self.f64(e.delay);
        self.u32(e.easing_kind);
        self.u32(e.easing_keyword);
        self.f64(e.bezier_x1);
        self.f64(e.bezier_y1);
        self.f64(e.bezier_x2);
        self.f64(e.bezier_y2);
        self.u32(e.steps_count);
        self.u32(e.steps_position);
        self.u32(e.iteration_kind);
        self.f64(e.iteration_count);
        self.u32(e.direction);
        self.u32(e.fill_mode);
        self.u32(e.play_state);
        self.f64_slice(&e.easing_stops);
    }
}

fn hash_string(value: &str) -> u64 {
    let mut h = H64::new();
    h.str(value);
    h.0
}

trait InternHash {
    fn write_hash(&self, h: &mut H64);
    fn hash64(&self) -> u64 {
        let mut h = H64::new();
        self.write_hash(&mut h);
        h.0
    }
}

impl InternHash for GradientRow {
    fn write_hash(&self, h: &mut H64) {
        h.u32(self.kind);
        h.f64(self.angle_value);
        h.u32(self.angle_unit);
        h.length(&self.center_x);
        h.length(&self.center_y);
        h.length(&self.end_x);
        h.length(&self.end_y);
        h.u32(self.shape);
        h.u32(self.size_kind);
        h.length(&self.size_x);
        h.length(&self.size_y);
        h.u64(self.stops.len() as u64);
        for stop in &self.stops {
            h.stop(stop);
        }
    }
}

impl InternHash for ShadowsRow {
    fn write_hash(&self, h: &mut H64) {
        h.u32(self.target);
        h.u32(self.box_layers);
        h.u32(self.text_layers);
        h.u64(self.layers.len() as u64);
        for layer in &self.layers {
            h.shadow_layer(layer);
        }
    }
}

impl InternHash for TransformRow {
    fn write_hash(&self, h: &mut H64) {
        h.f64_slice(&self.matrix);
        h.length(&self.origin_x);
        h.length(&self.origin_y);
        h.length(&self.origin_z);
        h.f64(self.translate_percent_x);
        h.f64(self.translate_percent_y);
        h.f64(self.translate_percent_cross_x);
        h.f64(self.translate_percent_cross_y);
        h.length(&self.perspective);
    }
}

impl InternHash for ClipShapeRow {
    fn write_hash(&self, h: &mut H64) {
        h.u32(self.kind);
        h.u32(self.fill_rule);
        h.u64(self.points.len() as u64);
        for (x, y) in &self.points {
            h.length(x);
            h.length(y);
        }
        h.length(&self.inset_top);
        h.length(&self.inset_right);
        h.length(&self.inset_bottom);
        h.length(&self.inset_left);
        h.u64(self.round_horizontal.len() as u64);
        for l in &self.round_horizontal {
            h.length(l);
        }
        h.u64(self.round_vertical.len() as u64);
        for l in &self.round_vertical {
            h.length(l);
        }
        h.axis(&self.radius);
        h.axis(&self.radius_x);
        h.axis(&self.radius_y);
        h.axis(&self.position_x);
        h.axis(&self.position_y);
        h.f64(self.ref_box_x);
        h.f64(self.ref_box_y);
        h.f64(self.ref_box_w);
        h.f64(self.ref_box_h);
    }
}

impl InternHash for FiltersRow {
    fn write_hash(&self, h: &mut H64) {
        h.u64(self.steps.len() as u64);
        for step in &self.steps {
            h.filter_step(step);
        }
    }
}

impl InternHash for BackgroundLayersRow {
    fn write_hash(&self, h: &mut H64) {
        h.u64(self.layers.len() as u64);
        for layer in &self.layers {
            h.bg_layer(layer);
        }
    }
}

impl InternHash for GridTracksRow {
    fn write_hash(&self, h: &mut H64) {
        h.u32(self.axis);
        h.track_list(&self.tracks);
        h.track_list(&self.column_tracks);
        h.track_list(&self.row_tracks);
        h.u32(self.auto_flow);
        h.grid_line(&self.column_start);
        h.grid_line(&self.column_end);
        h.grid_line(&self.row_start);
        h.grid_line(&self.row_end);
        h.u32(self.grid_flags);
        h.track_list(&self.auto_columns);
        h.track_list(&self.auto_rows);
    }
}

impl InternHash for TextExtrasRow {
    fn write_hash(&self, h: &mut H64) {
        h.bool(self.has_text_stroke);
        h.f64(self.text_stroke_width);
        h.color4(&self.text_stroke_color);
        h.bool(self.has_text_fill_color);
        h.color4(&self.text_fill_color);
        h.u32(self.font_variant_numeric_mask);
        h.u32(self.font_family_id);
        h.u32(self.font_style);
        h.u32(self.white_space);
        h.u32(self.word_break);
        h.u32(self.overflow_wrap);
        h.u32(self.flex_basis_kind);
        h.f64(self.flex_basis_value);
        h.f64(self.flex_basis_px_term);
        match &self.border_colors {
            Some(colors) => {
                h.u8(1);
                for c in colors {
                    h.color4(c);
                }
            }
            None => h.u8(0),
        }
    }
}

impl InternHash for TableStylesRow {
    fn write_hash(&self, h: &mut H64) {
        h.u32(self.table_layout);
        h.u32(self.border_collapse);
        h.length(&self.border_spacing_x);
        h.length(&self.border_spacing_y);
        h.u32(self.border_spacing_count);
        h.u32(self.caption_side);
        h.u32(self.empty_cells);
    }
}

impl InternHash for ImagesRow {
    fn write_hash(&self, h: &mut H64) {
        h.u32(self.resource_id);
        h.f64(self.intrinsic_width);
        h.f64(self.intrinsic_height);
        h.u32(self.object_fit);
        h.axis(&self.object_position_x);
        h.axis(&self.object_position_y);
    }
}

impl InternHash for AnimationsRow {
    fn write_hash(&self, h: &mut H64) {
        h.u64(self.entries.len() as u64);
        for entry in &self.entries {
            h.animation_entry(entry);
        }
    }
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
    fn string(&mut self, value: &str) {
        if value.is_ascii() {
            self.u32(value.len() as u32);
            self.out.reserve(value.len() * 2);
            for byte in value.bytes() {
                self.out.push(byte);
                self.out.push(0);
            }
            return;
        }
        let unit_count = value.encode_utf16().count();
        self.u32(unit_count as u32);
        self.out.reserve(unit_count * 2);
        for unit in value.encode_utf16() {
            self.out.extend_from_slice(&unit.to_le_bytes());
        }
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
    fn track(&mut self, node: &GridTrackNode) {
        self.u32(node.kind);
        self.u32(node.unit);
        self.f64(node.value);
        match node.px_term {
            Some(v) => {
                self.u8(1);
                self.f64(v);
            }
            None => self.u8(0),
        }
        self.u32(node.count_kind);
        self.u32(node.count);
        match &node.min {
            Some(child) => {
                self.u8(1);
                self.track(child);
            }
            None => self.u8(0),
        }
        match &node.max {
            Some(child) => {
                self.u8(1);
                self.track(child);
            }
            None => self.u8(0),
        }
        match &node.fit_value {
            Some(child) => {
                self.u8(1);
                self.track(child);
            }
            None => self.u8(0),
        }
        self.u32(node.tracks.len() as u32);
        for child in &node.tracks {
            self.track(child);
        }
        self.u32(node.name_ids.len() as u32);
        for id in &node.name_ids {
            self.u32(*id);
        }
    }
    fn track_list(&mut self, tracks: &[GridTrackNode]) {
        self.u32(tracks.len() as u32);
        for node in tracks {
            self.track(node);
        }
    }
    fn grid_line(&mut self, line: &GridLineRow) {
        self.u32(line.kind);
        self.u32(line.value);
        self.u32(line.name);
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
    // gridTracks (7)
    s.u32(tables.grid_tracks.len() as u32);
    for row in &tables.grid_tracks {
        s.u32(row.axis);
        s.track_list(&row.tracks);
        s.track_list(&row.column_tracks);
        s.track_list(&row.row_tracks);
        s.u32(row.auto_flow);
        s.grid_line(&row.column_start);
        s.grid_line(&row.column_end);
        s.grid_line(&row.row_start);
        s.grid_line(&row.row_end);
        s.u32(row.grid_flags);
        s.track_list(&row.auto_columns);
        s.track_list(&row.auto_rows);
    }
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
    // string intern pools (SST1 v2): resources, fontFamilies, keyframes,
    // properties — insertion order, 1-based ids; optional fifth gridLineNames
    // pool when named grid lines exist (M236).
    let has_grid_line_names = !tables.grid_line_names.is_empty();
    s.u32(if has_grid_line_names {
        SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES
    } else {
        SST1_STRING_POOL_COUNT
    });
    for pool in [
        &tables.resources,
        &tables.font_families,
        &tables.keyframes,
        &tables.properties,
    ] {
        s.u32(pool.len() as u32);
        for value in pool {
            s.string(value);
        }
    }
    if has_grid_line_names {
        s.u32(tables.grid_line_names.len() as u32);
        for value in &tables.grid_line_names {
            s.string(value);
        }
    }
    s.out
}

struct Sst1Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Sst1Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len() - self.offset
    }

    fn u8(&mut self) -> Result<u8, Sst1Error> {
        if self.remaining() < 1 {
            return Err(Sst1Error::Truncated);
        }
        let value = self.bytes[self.offset];
        self.offset += 1;
        Ok(value)
    }

    fn bool(&mut self) -> Result<bool, Sst1Error> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(Sst1Error::BadFlag),
        }
    }

    fn u32(&mut self) -> Result<u32, Sst1Error> {
        if self.remaining() < 4 {
            return Err(Sst1Error::Truncated);
        }
        let value = u32::from_le_bytes([
            self.bytes[self.offset],
            self.bytes[self.offset + 1],
            self.bytes[self.offset + 2],
            self.bytes[self.offset + 3],
        ]);
        self.offset += 4;
        Ok(value)
    }

    fn f64(&mut self) -> Result<f64, Sst1Error> {
        if self.remaining() < 8 {
            return Err(Sst1Error::Truncated);
        }
        let mut buf = [0u8; 8];
        buf.copy_from_slice(&self.bytes[self.offset..self.offset + 8]);
        self.offset += 8;
        Ok(f64::from_le_bytes(buf))
    }

    fn color(&mut self) -> Result<[f64; 4], Sst1Error> {
        Ok([self.f64()?, self.f64()?, self.f64()?, self.f64()?])
    }

    fn length(&mut self) -> Result<SideLength, Sst1Error> {
        let value = self.f64()?;
        let unit = self.u32()?;
        let px_term = if self.bool()? { Some(self.f64()?) } else { None };
        Ok(SideLength { value, unit, px_term })
    }

    fn axis(&mut self) -> Result<AxisPos, Sst1Error> {
        let kind = self.u32()?;
        let keyword = self.u32()?;
        let unit = self.u32()?;
        let value = self.f64()?;
        let px_term = if self.bool()? { Some(self.f64()?) } else { None };
        Ok(AxisPos { kind, keyword, unit, value, px_term })
    }

    fn track(&mut self, depth: usize) -> Result<GridTrackNode, Sst1Error> {
        if depth > 64 {
            return Err(Sst1Error::Truncated);
        }
        let kind = self.u32()?;
        let unit = self.u32()?;
        let value = self.f64()?;
        let px_term = if self.bool()? { Some(self.f64()?) } else { None };
        let count_kind = self.u32()?;
        let count = self.u32()?;
        let min = if self.bool()? { Some(Box::new(self.track(depth + 1)?)) } else { None };
        let max = if self.bool()? { Some(Box::new(self.track(depth + 1)?)) } else { None };
        let fit_value = if self.bool()? { Some(Box::new(self.track(depth + 1)?)) } else { None };
        let mut tracks = Vec::new();
        for _ in 0..self.count(10)? {
            tracks.push(self.track(depth + 1)?);
        }
        let mut name_ids = Vec::new();
        for _ in 0..self.count(4)? {
            name_ids.push(self.u32()?);
        }
        Ok(GridTrackNode {
            kind,
            unit,
            value,
            px_term,
            count_kind,
            count,
            min,
            max,
            fit_value,
            tracks,
            name_ids,
        })
    }

    fn track_list(&mut self) -> Result<Vec<GridTrackNode>, Sst1Error> {
        let mut out = Vec::new();
        for _ in 0..self.count(12)? {
            out.push(self.track(0)?);
        }
        Ok(out)
    }

    fn grid_line(&mut self) -> Result<GridLineRow, Sst1Error> {
        Ok(GridLineRow {
            kind: self.u32()?,
            value: self.u32()?,
            name: self.u32()?,
        })
    }

    fn count(&mut self, min_bytes: usize) -> Result<usize, Sst1Error> {
        let count = self.u32()? as usize;
        if count > self.remaining() / min_bytes.max(1) {
            return Err(Sst1Error::Truncated);
        }
        Ok(count)
    }

    fn string(&mut self) -> Result<String, Sst1Error> {
        let units = self.u32()? as usize;
        if units > SST1_MAX_STRING_UNITS {
            return Err(Sst1Error::Truncated);
        }
        if units > self.remaining() / 2 {
            return Err(Sst1Error::Truncated);
        }
        let mut buf: Vec<u16> = Vec::with_capacity(units);
        for _ in 0..units {
            let low = self.bytes[self.offset] as u16;
            let high = self.bytes[self.offset + 1] as u16;
            self.offset += 2;
            buf.push(low | (high << 8));
        }
        Ok(String::from_utf16_lossy(&buf))
    }
}

/// Decode an SST1 side-table dump (mirrors `serialize_side_tables`).
///
/// Fail-closed: bad magic, any version other than [`SST1_VERSION`], wrong
/// table/pool counts, non-zero `gridTracks`, invalid boolean flags, truncated
/// input and trailing bytes all return a typed [`Sst1Error`].
pub fn decode_side_tables(bytes: &[u8]) -> Result<SideTables, Sst1Error> {
    let mut r = Sst1Reader::new(bytes);
    if r.remaining() < 4 {
        return Err(Sst1Error::Truncated);
    }
    if &bytes[..4] != SST1_MAGIC.as_slice() {
        return Err(Sst1Error::BadMagic);
    }
    r.offset = 4;
    if r.u32()? != SST1_VERSION {
        return Err(Sst1Error::BadVersion);
    }
    if r.u32()? as usize != SIDE_TABLE_COUNT {
        return Err(Sst1Error::BadTableCount);
    }

    let mut tables = SideTables::default();

    // gradients (0)
    for _ in 0..r.count(SST1_GRADIENT_MIN_BYTES)? {
        let kind = r.u32()?;
        let angle_value = r.f64()?;
        let angle_unit = r.u32()?;
        let center_x = r.length()?;
        let center_y = r.length()?;
        let end_x = r.length()?;
        let end_y = r.length()?;
        let shape = r.u32()?;
        let size_kind = r.u32()?;
        let size_x = r.length()?;
        let size_y = r.length()?;
        let mut stops = Vec::new();
        for _ in 0..r.count(4 + 32)? {
            stops.push(GradientStopRow { offset: r.length()?, color: r.color()? });
        }
        tables.gradients.push(GradientRow {
            kind,
            angle_value,
            angle_unit,
            center_x,
            center_y,
            end_x,
            end_y,
            shape,
            size_kind,
            size_x,
            size_y,
            stops,
        });
    }

    // shadows (1)
    for _ in 0..r.count(SST1_SHADOW_ROW_MIN_BYTES)? {
        let target = r.u32()?;
        let box_layers = r.u32()?;
        let text_layers = r.u32()?;
        let mut layers = Vec::new();
        for _ in 0..r.count(SST1_SHADOW_LAYER_MIN_BYTES)? {
            layers.push(ShadowLayerRow {
                offset_x: r.f64()?,
                offset_y: r.f64()?,
                blur: r.f64()?,
                spread: r.f64()?,
                color: r.color()?,
                inset: r.bool()?,
            });
        }
        tables.shadows.push(ShadowsRow { target, box_layers, text_layers, layers });
    }

    // transforms (2)
    for _ in 0..r.count(SST1_TRANSFORM_MIN_BYTES)? {
        let matrix = [
            r.f64()?, r.f64()?, r.f64()?, r.f64()?, r.f64()?, r.f64()?,
        ];
        let origin_x = r.length()?;
        let origin_y = r.length()?;
        let origin_z = r.length()?;
        let translate_percent_x = r.f64()?;
        let translate_percent_y = r.f64()?;
        let translate_percent_cross_x = r.f64()?;
        let translate_percent_cross_y = r.f64()?;
        let perspective = r.length()?;
        tables.transforms.push(TransformRow {
            matrix,
            origin_x,
            origin_y,
            origin_z,
            translate_percent_x,
            translate_percent_y,
            translate_percent_cross_x,
            translate_percent_cross_y,
            perspective,
        });
    }

    // clipShapes (3)
    for _ in 0..r.count(SST1_CLIP_MIN_BYTES)? {
        let kind = r.u32()?;
        let fill_rule = r.u32()?;
        let mut points = Vec::new();
        for _ in 0..r.count(26)? {
            points.push((r.length()?, r.length()?));
        }
        let inset_top = r.length()?;
        let inset_right = r.length()?;
        let inset_bottom = r.length()?;
        let inset_left = r.length()?;
        let mut round_horizontal = Vec::new();
        for _ in 0..r.count(13)? {
            round_horizontal.push(r.length()?);
        }
        let mut round_vertical = Vec::new();
        for _ in 0..r.count(13)? {
            round_vertical.push(r.length()?);
        }
        let radius = r.axis()?;
        let radius_x = r.axis()?;
        let radius_y = r.axis()?;
        let position_x = r.axis()?;
        let position_y = r.axis()?;
        let ref_box_x = r.f64()?;
        let ref_box_y = r.f64()?;
        let ref_box_w = r.f64()?;
        let ref_box_h = r.f64()?;
        tables.clip_shapes.push(ClipShapeRow {
            kind,
            fill_rule,
            points,
            inset_top,
            inset_right,
            inset_bottom,
            inset_left,
            round_horizontal,
            round_vertical,
            radius,
            radius_x,
            radius_y,
            position_x,
            position_y,
            ref_box_x,
            ref_box_y,
            ref_box_w,
            ref_box_h,
        });
    }

    // filters (4), backdropFilters (5)
    for table_index in 0..2 {
        let mut rows = Vec::new();
        for _ in 0..r.count(4)? {
            let mut steps = Vec::new();
            for _ in 0..r.count(SST1_FILTER_STEP_MIN_BYTES)? {
                steps.push(FilterStepRow {
                    kind: r.u32()?,
                    value: r.f64()?,
                    resource_id: r.u32()?,
                    shadow_ref: r.u32()?,
                    offset_x: r.f64()?,
                    offset_y: r.f64()?,
                    blur: r.f64()?,
                    color: r.color()?,
                });
            }
            rows.push(FiltersRow { steps });
        }
        if table_index == 0 {
            tables.filters = rows;
        } else {
            tables.backdrop_filters = rows;
        }
    }

    // backgroundLayers (6)
    for _ in 0..r.count(4)? {
        let mut layers = Vec::new();
        for _ in 0..r.count(SST1_BG_LAYER_MIN_BYTES)? {
            layers.push(BgLayerRow {
                kind: r.u32()?,
                color: r.color()?,
                gradient_ref: r.u32()?,
                image_ref: r.u32()?,
                size_kind: r.u32()?,
                size_x: r.length()?,
                size_y: r.length()?,
                position_x: r.axis()?,
                position_y: r.axis()?,
                repeat_x: r.u32()?,
                repeat_y: r.u32()?,
                clip: r.u32()?,
                origin: r.u32()?,
                attachment: r.u32()?,
            });
        }
        tables.background_layers.push(BackgroundLayersRow { layers });
    }

    // gridTracks (7)
    for _ in 0..r.count(12)? {
        let axis = r.u32()?;
        let tracks = r.track_list()?;
        let column_tracks = r.track_list()?;
        let row_tracks = r.track_list()?;
        let auto_flow = r.u32()?;
        let column_start = r.grid_line()?;
        let column_end = r.grid_line()?;
        let row_start = r.grid_line()?;
        let row_end = r.grid_line()?;
        let grid_flags = r.u32()?;
        let auto_columns = r.track_list()?;
        let auto_rows = r.track_list()?;
        tables.grid_tracks.push(GridTracksRow {
            axis,
            tracks,
            column_tracks,
            row_tracks,
            auto_flow,
            column_start,
            column_end,
            row_start,
            row_end,
            grid_flags,
            auto_columns,
            auto_rows,
        });
    }

    // animations (8)
    for _ in 0..r.count(4)? {
        let mut entries = Vec::new();
        for _ in 0..r.count(SST1_ANIMATION_ENTRY_MIN_BYTES)? {
            let entry_kind = r.u32()?;
            let keyframes_ref = r.u32()?;
            let property_id = r.u32()?;
            let duration = r.f64()?;
            let delay = r.f64()?;
            let easing_kind = r.u32()?;
            let easing_keyword = r.u32()?;
            let bezier_x1 = r.f64()?;
            let bezier_y1 = r.f64()?;
            let bezier_x2 = r.f64()?;
            let bezier_y2 = r.f64()?;
            let steps_count = r.u32()?;
            let steps_position = r.u32()?;
            let iteration_kind = r.u32()?;
            let iteration_count = r.f64()?;
            let direction = r.u32()?;
            let fill_mode = r.u32()?;
            let play_state = r.u32()?;
            let mut easing_stops = Vec::new();
            for _ in 0..r.count(8)? {
                easing_stops.push(r.f64()?);
            }
            entries.push(AnimationEntryRow {
                entry_kind,
                keyframes_ref,
                property_id,
                duration,
                delay,
                easing_kind,
                easing_keyword,
                bezier_x1,
                bezier_y1,
                bezier_x2,
                bezier_y2,
                steps_count,
                steps_position,
                iteration_kind,
                iteration_count,
                direction,
                fill_mode,
                play_state,
                easing_stops,
            });
        }
        tables.animations.push(AnimationsRow { entries });
    }

    // textExtras (9)
    for _ in 0..r.count(SST1_TEXT_EXTRAS_MIN_BYTES)? {
        let has_text_stroke = r.bool()?;
        let text_stroke_width = r.f64()?;
        let text_stroke_color = r.color()?;
        let has_text_fill_color = r.bool()?;
        let text_fill_color = r.color()?;
        let font_variant_numeric_mask = r.u32()?;
        let font_family_id = r.u32()?;
        let font_style = r.u32()?;
        let white_space = r.u32()?;
        let word_break = r.u32()?;
        let overflow_wrap = r.u32()?;
        let flex_basis_kind = r.u32()?;
        let (flex_basis_value, flex_basis_px_term) = if flex_basis_kind != 0 {
            (r.f64()?, r.f64()?)
        } else {
            (0.0, 0.0)
        };
        tables.text_extras.push(TextExtrasRow {
            has_text_stroke,
            text_stroke_width,
            text_stroke_color,
            has_text_fill_color,
            text_fill_color,
            font_variant_numeric_mask,
            font_family_id,
            font_style,
            white_space,
            word_break,
            overflow_wrap,
            flex_basis_kind,
            flex_basis_value,
            flex_basis_px_term,
            border_colors: None,
        });
    }

    // tableStyles (10)
    for _ in 0..r.count(SST1_TABLE_STYLE_MIN_BYTES)? {
        tables.table_styles.push(TableStylesRow {
            table_layout: r.u32()?,
            border_collapse: r.u32()?,
            border_spacing_x: r.length()?,
            border_spacing_y: r.length()?,
            border_spacing_count: r.u32()?,
            caption_side: r.u32()?,
            empty_cells: r.u32()?,
        });
    }

    // images (11)
    for _ in 0..r.count(SST1_IMAGE_MIN_BYTES)? {
        tables.images.push(ImagesRow {
            resource_id: r.u32()?,
            intrinsic_width: r.f64()?,
            intrinsic_height: r.f64()?,
            object_fit: r.u32()?,
            object_position_x: r.axis()?,
            object_position_y: r.axis()?,
        });
    }

    // string intern pools (SST1 v2; optional fifth gridLineNames pool)
    let pool_count = r.u32()?;
    if pool_count != SST1_STRING_POOL_COUNT
        && pool_count != SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES
    {
        return Err(Sst1Error::BadPoolCount);
    }
    let mut pools: [Vec<String>; 4] = Default::default();
    for pool in pools.iter_mut() {
        for _ in 0..r.count(SST1_POOL_MIN_BYTES)? {
            pool.push(r.string()?);
        }
    }
    let [resources, font_families, keyframes, properties] = pools;
    tables.resources = resources;
    tables.font_families = font_families;
    tables.keyframes = keyframes;
    tables.properties = properties;
    if pool_count == SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES {
        let mut grid_line_names = Vec::new();
        for _ in 0..r.count(SST1_POOL_MIN_BYTES)? {
            grid_line_names.push(r.string()?);
        }
        tables.grid_line_names = grid_line_names;
    }

    if r.remaining() != 0 {
        return Err(Sst1Error::TrailingBytes);
    }
    Ok(tables)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_text_extras() -> TextExtrasRow {
        TextExtrasRow {
            has_text_stroke: true,
            text_stroke_width: 1.5,
            text_stroke_color: [0.1, 0.2, 0.3, 1.0],
            has_text_fill_color: true,
            text_fill_color: [0.9, 0.8, 0.7, 0.6],
            font_variant_numeric_mask: 5,
            font_family_id: 2,
            font_style: 2,
            white_space: 3,
            word_break: 4,
            overflow_wrap: 5,
            flex_basis_kind: 2,
            flex_basis_value: 42.5,
            flex_basis_px_term: 3.25,
            border_colors: None,
        }
    }

    fn sample_tables() -> SideTables {
        let mut tables = SideTables::default();
        let px_term = Some(2.5);
        tables.gradients.push(GradientRow {
            kind: 2,
            angle_value: 45.0,
            angle_unit: 1,
            center_x: SideLength::with_px_term(10.0, 8, px_term),
            center_y: SideLength::new(20.0, 2),
            end_x: SideLength::unset(),
            end_y: SideLength::unset(),
            shape: 1,
            size_kind: 2,
            size_x: SideLength::new(30.0, 3),
            size_y: SideLength::new(40.0, 4),
            stops: vec![
                GradientStopRow { offset: SideLength::new(0.0, 2), color: [1.0, 0.0, 0.0, 1.0] },
                GradientStopRow {
                    offset: SideLength::with_px_term(50.0, 8, Some(-1.5)),
                    color: [0.0, 1.0, 0.0, 0.5],
                },
            ],
        });
        tables.shadows.push(ShadowsRow {
            target: 1,
            box_layers: 1,
            text_layers: 0,
            layers: vec![ShadowLayerRow {
                offset_x: 1.0,
                offset_y: 2.0,
                blur: 3.0,
                spread: 4.0,
                color: [0.0, 0.0, 0.0, 0.5],
                inset: true,
            }],
        });
        tables.transforms.push(TransformRow {
            matrix: [1.0, 2.0, 3.0, 4.0, 5.0, 6.0],
            origin_x: SideLength::new(10.0, 1),
            origin_y: SideLength::with_px_term(20.0, 8, Some(4.0)),
            origin_z: SideLength::unset(),
            translate_percent_x: 12.5,
            translate_percent_y: 25.0,
            translate_percent_cross_x: -3.0,
            translate_percent_cross_y: 4.0,
            perspective: SideLength::new(500.0, 1),
        });
        tables.clip_shapes.push(ClipShapeRow {
            kind: 1,
            fill_rule: 2,
            points: vec![(SideLength::new(1.0, 1), SideLength::new(2.0, 1))],
            inset_top: SideLength::new(3.0, 1),
            inset_right: SideLength::new(4.0, 1),
            inset_bottom: SideLength::new(5.0, 1),
            inset_left: SideLength::with_px_term(6.0, 8, Some(7.0)),
            round_horizontal: vec![SideLength::new(8.0, 1)],
            round_vertical: vec![SideLength::new(9.0, 1)],
            radius: AxisPos::keyword(4),
            radius_x: AxisPos::from_length(SideLength::new(10.0, 1)),
            radius_y: AxisPos::from_length(SideLength::with_px_term(11.0, 8, Some(1.0))),
            position_x: AxisPos::keyword(2),
            position_y: AxisPos::keyword(3),
            ref_box_x: 1.0,
            ref_box_y: 2.0,
            ref_box_w: 3.0,
            ref_box_h: 4.0,
        });
        let filter_step = FilterStepRow {
            kind: 9,
            value: 90.0,
            resource_id: 1,
            shadow_ref: 2,
            offset_x: 1.0,
            offset_y: 2.0,
            blur: 3.0,
            color: [0.2, 0.3, 0.4, 1.0],
        };
        tables.filters.push(FiltersRow { steps: vec![filter_step.clone()] });
        tables.backdrop_filters.push(FiltersRow { steps: vec![filter_step] });
        tables.background_layers.push(BackgroundLayersRow {
            layers: vec![BgLayerRow {
                kind: 2,
                color: [0.1, 0.2, 0.3, 0.4],
                gradient_ref: 1,
                image_ref: 2,
                size_kind: 3,
                size_x: SideLength::with_px_term(10.0, 8, Some(2.0)),
                size_y: SideLength::new(20.0, 2),
                position_x: AxisPos::keyword(1),
                position_y: AxisPos::from_length(SideLength::new(30.0, 1)),
                repeat_x: 1,
                repeat_y: 2,
                clip: 3,
                origin: 4,
                attachment: 5,
            }],
        });
        tables.animations.push(AnimationsRow {
            entries: vec![AnimationEntryRow {
                entry_kind: 1,
                keyframes_ref: 2,
                property_id: 3,
                duration: 1.5,
                delay: 0.25,
                easing_kind: 2,
                easing_keyword: 4,
                bezier_x1: 0.1,
                bezier_y1: 0.2,
                bezier_x2: 0.3,
                bezier_y2: 0.4,
                steps_count: 4,
                steps_position: 5,
                iteration_kind: 2,
                iteration_count: 3.0,
                direction: 4,
                fill_mode: 2,
                play_state: 1,
                easing_stops: vec![0.25, 0.75],
            }],
        });
        tables.text_extras.push(sample_text_extras());
        tables.table_styles.push(TableStylesRow {
            table_layout: 2,
            border_collapse: 1,
            border_spacing_x: SideLength::new(1.0, 1),
            border_spacing_y: SideLength::with_px_term(2.0, 8, Some(3.0)),
            border_spacing_count: 2,
            caption_side: 3,
            empty_cells: 2,
        });
        tables.images.push(ImagesRow {
            resource_id: 1,
            intrinsic_width: 64.0,
            intrinsic_height: 32.0,
            object_fit: 4,
            object_position_x: AxisPos::from_length(SideLength::new(50.0, 2)),
            object_position_y: AxisPos::keyword(2),
        });
        let mut line_names = GridTrackNode::simple(9);
        line_names.name_ids = vec![1];
        let mut repeat = GridTrackNode::simple(8);
        repeat.count_kind = 1;
        repeat.count = 2;
        repeat.tracks = vec![GridTrackNode::simple(4)];
        let mut minmax = GridTrackNode::simple(6);
        minmax.min = Some(Box::new({
            let mut n = GridTrackNode::simple(2);
            n.unit = 1;
            n.value = 10.0;
            n
        }));
        minmax.max = Some(Box::new(GridTrackNode::simple(3)));
        tables.grid_tracks.push(GridTracksRow {
            axis: 3,
            tracks: vec![line_names.clone(), minmax.clone(), repeat.clone()],
            column_tracks: vec![line_names, minmax],
            row_tracks: vec![repeat],
            auto_flow: 6,
            column_start: GridLineRow { kind: 3, value: 1, name: 1 },
            column_end: GridLineRow { kind: 4, value: 2, name: 1 },
            row_start: GridLineRow { kind: 1, value: 2, name: 0 },
            row_end: GridLineRow { kind: 2, value: 3, name: 0 },
            grid_flags: 1,
            auto_columns: vec![GridTrackNode::simple(1)],
            auto_rows: vec![GridTrackNode::simple(5)],
        });
        tables.resources = vec![
            "https://x/a.png".to_string(),
            "https://x/emoji-\u{1F600}.png".to_string(),
        ];
        tables.font_families = vec!["Arial".to_string(), "\"Test Font\", monospace".to_string()];
        tables.keyframes = vec!["spin".to_string(), "fade".to_string()];
        tables.properties = vec!["opacity".to_string(), "transform".to_string()];
        tables.grid_line_names = vec!["main".to_string()];
        tables
    }

    #[test]
    fn interns_rows_and_strings_stably() {
        let mut tables = SideTables::default();
        let row = sample_text_extras();
        let a = tables.intern_text_extras(row.clone());
        let b = tables.intern_text_extras(row.clone());
        assert_eq!(a, 1);
        assert_eq!(b, 1);
        let mut other = row;
        other.font_style = 3;
        assert_eq!(tables.intern_text_extras(other), 2);
        assert_eq!(tables.intern_font_family("Arial"), 1);
        assert_eq!(tables.intern_font_family("Arial"), 1);
        assert_eq!(tables.intern_font_family("Test Font"), 2);
        assert_eq!(tables.intern_resource("https://x/a.png"), 1);
        assert_eq!(tables.intern_keyframes("spin"), 1);
        assert_eq!(tables.intern_keyframes("spin"), 1);
        assert_eq!(tables.intern_property("opacity"), 1);
        assert_eq!(tables.intern_property("transform"), 2);
    }

    #[test]
    fn serializes_deterministically_with_version_2_header() {
        let tables = sample_tables();
        let a = serialize_side_tables(&tables);
        let b = serialize_side_tables(&tables);
        assert_eq!(a, b);
        assert_eq!(&a[..4], &SST1_MAGIC);
        assert_eq!(u32::from_le_bytes([a[4], a[5], a[6], a[7]]), SST1_VERSION);
        assert_eq!(SST1_VERSION, 2);
        assert_eq!(&a[8..12], &(SIDE_TABLE_COUNT as u32).to_le_bytes());
        // A second independently constructed equal table set serializes
        // byte-identically (deterministic pool ordering).
        assert_eq!(a, serialize_side_tables(&sample_tables()));
    }

    #[test]
    fn decodes_all_tables_and_four_string_pools_roundtrip() {
        let tables = sample_tables();
        let bytes = serialize_side_tables(&tables);
        let decoded = decode_side_tables(&bytes).expect("decode SST1 v2");
        assert_eq!(decoded, tables);
        assert_eq!(decoded.resources.len(), 2);
        assert_eq!(decoded.font_families.len(), 2);
        assert_eq!(decoded.keyframes.len(), 2);
        assert_eq!(decoded.properties.len(), 2);
        assert_eq!(decoded.grid_tracks.len(), 1);
        assert_eq!(decoded.grid_line_names, vec!["main".to_string()]);
        // SST1 gridTracks row encoding round-trips nested track nodes, the
        // extension lines/autoFlow/flags and auto track lists.
        let row = &decoded.grid_tracks[0];
        assert_eq!(row.axis, 3);
        assert_eq!(row.tracks.len(), 3);
        assert_eq!(row.column_tracks.len(), 2);
        assert_eq!(row.row_tracks.len(), 1);
        assert_eq!(row.auto_flow, 6);
        assert_eq!(row.column_start, GridLineRow { kind: 3, value: 1, name: 1 });
        assert_eq!(row.column_end, GridLineRow { kind: 4, value: 2, name: 1 });
        assert_eq!(row.auto_columns.len(), 1);
        assert_eq!(row.auto_rows.len(), 1);
        assert_eq!(decoded.resources[1], "https://x/emoji-\u{1F600}.png");
        assert_eq!(decoded.font_families[1], "\"Test Font\", monospace");
        // Empty tables still carry the 4 empty string pools (v2 trailer).
        let empty = SideTables::default();
        let empty_bytes = serialize_side_tables(&empty);
        assert_eq!(empty_bytes.len(), 12 + 12 * 4 + 4 + 4 * 4);
        assert_eq!(decode_side_tables(&empty_bytes).unwrap(), empty);
    }

    #[test]
    fn decodes_many_table_style_rows_roundtrip() {
        // Regression for the overstated per-row minimum: with 46-byte
        // minimal rows (no px_term), >= 7 rows shrank the trailing budget
        // below `count * 50` and valid dumps were rejected as Truncated.
        let mut tables = SideTables::default();
        for i in 0..10u32 {
            tables.table_styles.push(TableStylesRow {
                table_layout: i % 3,
                border_collapse: (i + 1) % 2,
                border_spacing_x: SideLength::new(i as f64, 1),
                border_spacing_y: SideLength::new((i as f64) * 0.5, 2),
                border_spacing_count: i % 5,
                caption_side: i % 2,
                empty_cells: i % 3,
            });
        }
        let bytes = serialize_side_tables(&tables);
        assert_eq!(decode_side_tables(&bytes), Ok(tables));
    }

    #[test]
    fn decode_fails_closed_on_version_mismatch_and_format_errors() {
        let bytes = serialize_side_tables(&SideTables::default());
        let mut bad_magic = bytes.clone();
        bad_magic[0] = b'X';
        assert_eq!(decode_side_tables(&bad_magic), Err(Sst1Error::BadMagic));

        // Legacy SST1 v1 header is rejected (version mismatch fail-closed).
        let mut v1 = bytes.clone();
        v1[4..8].copy_from_slice(&1u32.to_le_bytes());
        assert_eq!(decode_side_tables(&v1), Err(Sst1Error::BadVersion));
        let mut v3 = bytes.clone();
        v3[4..8].copy_from_slice(&3u32.to_le_bytes());
        assert_eq!(decode_side_tables(&v3), Err(Sst1Error::BadVersion));

        let mut bad_tables = bytes.clone();
        bad_tables[8..12].copy_from_slice(&(SIDE_TABLE_COUNT as u32 - 1).to_le_bytes());
        assert_eq!(decode_side_tables(&bad_tables), Err(Sst1Error::BadTableCount));

        // Pool count accepts 4 (legacy) or 5 (with gridLineNames) only.
        let pool_count_offset = 12 + 12 * 4;
        let mut bad_pools = bytes.clone();
        bad_pools[pool_count_offset..pool_count_offset + 4].copy_from_slice(&3u32.to_le_bytes());
        assert_eq!(decode_side_tables(&bad_pools), Err(Sst1Error::BadPoolCount));
        let mut six_pools = bytes.clone();
        six_pools[pool_count_offset..pool_count_offset + 4].copy_from_slice(&6u32.to_le_bytes());
        assert_eq!(decode_side_tables(&six_pools), Err(Sst1Error::BadPoolCount));

        // Truncation at every structural boundary fails closed.
        for cut in [0, 1, 3, 4, 7, 8, 11, 12, 16, 32, 60, 64, 68, bytes.len() - 1] {
            assert_eq!(
                decode_side_tables(&bytes[..cut]),
                Err(Sst1Error::Truncated),
                "truncated at {cut}"
            );
        }

        // Trailing bytes after the pool trailer are rejected.
        let mut trailing = bytes.clone();
        trailing.push(0);
        assert_eq!(decode_side_tables(&trailing), Err(Sst1Error::TrailingBytes));

        // Invalid boolean flag byte (shadow layer inset) fails closed.
        let mut shadow_tables = SideTables::default();
        shadow_tables.shadows.push(ShadowsRow {
            target: 0,
            box_layers: 1,
            text_layers: 0,
            layers: vec![ShadowLayerRow {
                offset_x: 0.0,
                offset_y: 0.0,
                blur: 0.0,
                spread: 0.0,
                color: [0.0; 4],
                inset: false,
            }],
        });
        let mut shadow_bytes = serialize_side_tables(&shadow_tables);
        // header 12 + gradients count 4 + shadows count 4 + row (target, box,
        // text, layer count = 16) + 4 f64 offsets (32) + color (32) = 100.
        let inset_flag_offset = 12 + 4 + 4 + 16 + 32 + 32;
        shadow_bytes[inset_flag_offset] = 2;
        assert_eq!(decode_side_tables(&shadow_bytes), Err(Sst1Error::BadFlag));
    }

    #[test]
    fn snapshot_and_restore_roll_back_interning() {
        let mut tables = SideTables::default();
        let row = sample_text_extras();
        assert_eq!(tables.intern_text_extras(row.clone()), 1);
        assert_eq!(tables.intern_resource("https://x/a.png"), 1);
        assert_eq!(tables.intern_font_family("Arial"), 1);
        assert_eq!(tables.intern_keyframes("spin"), 1);
        assert_eq!(tables.intern_property("opacity"), 1);
        let snap = tables.snapshot();
        let mut other = row;
        other.font_style = 3;
        assert_eq!(tables.intern_text_extras(other), 2);
        assert_eq!(tables.intern_resource("https://x/b.png"), 2);
        assert_eq!(tables.intern_font_family("Comic"), 2);
        assert_eq!(tables.intern_keyframes("fade"), 2);
        assert_eq!(tables.intern_property("transform"), 2);
        tables.restore(snap);
        assert_eq!(tables.text_extras.len(), 1);
        assert_eq!(tables.resources, vec!["https://x/a.png".to_string()]);
        assert_eq!(tables.font_families, vec!["Arial".to_string()]);
        assert_eq!(tables.keyframes, vec!["spin".to_string()]);
        assert_eq!(tables.properties, vec!["opacity".to_string()]);
        // interning after restore reuses ids deterministically
        assert_eq!(tables.intern_resource("https://x/b.png"), 2);
        assert_eq!(tables.intern_font_family("Comic"), 2);
        assert_eq!(tables.intern_keyframes("fade"), 2);
        assert_eq!(tables.intern_property("transform"), 2);
    }

    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            self.0 >> 16
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    fn fuzz_f64(rng: &mut Lcg) -> f64 {
        const SPECIAL: [f64; 12] = [
            0.0,
            -0.0,
            1.0,
            -1.0,
            0.5,
            -0.5,
            2.5,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            10.0,
            -10.0,
        ];
        match rng.below(400) {
            0 => return f64::NAN,
            1 => return f64::INFINITY,
            2 => return f64::NEG_INFINITY,
            _ => {}
        }
        match rng.below(20) {
            0..=7 => SPECIAL[[0, 1, 2, 3, 4, 5, 6, 10][rng.below(8)]],
            8..=11 => 0.0,
            12..=14 => -0.0,
            _ => (rng.below(17) as f64 - 8.0) * 0.5,
        }
    }

    fn fuzz_len(rng: &mut Lcg) -> SideLength {
        SideLength {
            value: fuzz_f64(rng),
            unit: rng.below(9) as u32,
            px_term: if rng.below(3) == 0 { None } else { Some(fuzz_f64(rng)) },
        }
    }

    fn fuzz_axis(rng: &mut Lcg) -> AxisPos {
        AxisPos {
            kind: rng.below(4) as u32,
            keyword: rng.below(6) as u32,
            unit: rng.below(5) as u32,
            value: fuzz_f64(rng),
            px_term: if rng.below(2) == 0 { None } else { Some(fuzz_f64(rng)) },
        }
    }

    fn fuzz_color(rng: &mut Lcg) -> [f64; 4] {
        [fuzz_f64(rng), fuzz_f64(rng), fuzz_f64(rng), fuzz_f64(rng)]
    }

    fn fuzz_string(rng: &mut Lcg) -> String {
        match rng.below(12) {
            0 => String::new(),
            1 => "Arial".to_string(),
            2 => "\"Test Font\", monospace".to_string(),
            3 => "😀-grid-line".to_string(),
            4 => "a".repeat(300 + rng.below(200)),
            _ => {
                let len = rng.below(24);
                (0..len)
                    .map(|_| char::from(b'a' + (rng.below(5) as u8)))
                    .collect()
            }
        }
    }

    fn perturb_len(l: &mut SideLength, rng: &mut Lcg) {
        match rng.below(3) {
            0 => l.value = fuzz_f64(rng),
            1 => l.unit = rng.below(9) as u32,
            _ => l.px_term = if rng.below(2) == 0 { None } else { Some(fuzz_f64(rng)) },
        }
    }

    fn gen_gradient(rng: &mut Lcg) -> GradientRow {
        let stops = (0..rng.below(4))
            .map(|_| GradientStopRow { offset: fuzz_len(rng), color: fuzz_color(rng) })
            .collect();
        GradientRow {
            kind: rng.below(6) as u32,
            angle_value: fuzz_f64(rng),
            angle_unit: rng.below(4) as u32,
            center_x: fuzz_len(rng),
            center_y: fuzz_len(rng),
            end_x: fuzz_len(rng),
            end_y: fuzz_len(rng),
            shape: rng.below(3) as u32,
            size_kind: rng.below(4) as u32,
            size_x: fuzz_len(rng),
            size_y: fuzz_len(rng),
            stops,
        }
    }

    fn perturb_gradient(r: &mut GradientRow, rng: &mut Lcg) {
        match rng.below(6) {
            0 => r.angle_value = fuzz_f64(rng),
            1 => r.kind = rng.below(6) as u32,
            2 => perturb_len(&mut r.center_x, rng),
            3 => perturb_len(&mut r.size_y, rng),
            4 => {
                let _idx = rng.below(r.stops.len().max(1));
                if let Some(s) = r.stops.get_mut(_idx) {
                    s.color = fuzz_color(rng);
                }
            }
            _ => r.stops.push(GradientStopRow { offset: fuzz_len(rng), color: fuzz_color(rng) }),
        }
    }

    fn gen_shadows(rng: &mut Lcg) -> ShadowsRow {
        let layers = (0..rng.below(4))
            .map(|_| ShadowLayerRow {
                offset_x: fuzz_f64(rng),
                offset_y: fuzz_f64(rng),
                blur: fuzz_f64(rng),
                spread: fuzz_f64(rng),
                color: fuzz_color(rng),
                inset: rng.below(2) == 0,
            })
            .collect();
        ShadowsRow {
            target: rng.below(4) as u32,
            box_layers: rng.below(3) as u32,
            text_layers: rng.below(3) as u32,
            layers,
        }
    }

    fn perturb_shadows(r: &mut ShadowsRow, rng: &mut Lcg) {
        match rng.below(4) {
            0 => r.target = rng.below(4) as u32,
            1 => {
                let _idx = rng.below(r.layers.len().max(1));
                if let Some(l) = r.layers.get_mut(_idx) {
                    l.blur = fuzz_f64(rng);
                    l.inset = !l.inset;
                }
            }
            _ => r.layers.push(ShadowLayerRow {
                offset_x: 0.0,
                offset_y: -0.0,
                blur: fuzz_f64(rng),
                spread: 0.0,
                color: fuzz_color(rng),
                inset: false,
            }),
        }
    }

    fn gen_transform(rng: &mut Lcg) -> TransformRow {
        TransformRow {
            matrix: [
                fuzz_f64(rng),
                fuzz_f64(rng),
                fuzz_f64(rng),
                fuzz_f64(rng),
                fuzz_f64(rng),
                fuzz_f64(rng),
            ],
            origin_x: fuzz_len(rng),
            origin_y: fuzz_len(rng),
            origin_z: fuzz_len(rng),
            translate_percent_x: fuzz_f64(rng),
            translate_percent_y: fuzz_f64(rng),
            translate_percent_cross_x: fuzz_f64(rng),
            translate_percent_cross_y: fuzz_f64(rng),
            perspective: fuzz_len(rng),
        }
    }

    fn perturb_transform(r: &mut TransformRow, rng: &mut Lcg) {
        match rng.below(3) {
            0 => r.matrix[rng.below(6)] = fuzz_f64(rng),
            1 => perturb_len(&mut r.origin_x, rng),
            _ => r.translate_percent_x = fuzz_f64(rng),
        }
    }

    fn gen_clip(rng: &mut Lcg) -> ClipShapeRow {
        let points = (0..rng.below(4)).map(|_| (fuzz_len(rng), fuzz_len(rng))).collect();
        let rh = (0..rng.below(3)).map(|_| fuzz_len(rng)).collect();
        let rv = (0..rng.below(3)).map(|_| fuzz_len(rng)).collect();
        ClipShapeRow {
            kind: rng.below(5) as u32,
            fill_rule: rng.below(3) as u32,
            points,
            inset_top: fuzz_len(rng),
            inset_right: fuzz_len(rng),
            inset_bottom: fuzz_len(rng),
            inset_left: fuzz_len(rng),
            round_horizontal: rh,
            round_vertical: rv,
            radius: fuzz_axis(rng),
            radius_x: fuzz_axis(rng),
            radius_y: fuzz_axis(rng),
            position_x: fuzz_axis(rng),
            position_y: fuzz_axis(rng),
            ref_box_x: fuzz_f64(rng),
            ref_box_y: fuzz_f64(rng),
            ref_box_w: fuzz_f64(rng),
            ref_box_h: fuzz_f64(rng),
        }
    }

    fn perturb_clip(r: &mut ClipShapeRow, rng: &mut Lcg) {
        match rng.below(3) {
            0 => perturb_len(&mut r.inset_top, rng),
            1 => r.position_x.value = fuzz_f64(rng),
            _ => r.kind = rng.below(5) as u32,
        }
    }

    fn fuzz_filter_step(rng: &mut Lcg) -> FilterStepRow {
        FilterStepRow {
            kind: rng.below(6) as u32,
            value: fuzz_f64(rng),
            resource_id: rng.below(5) as u32,
            shadow_ref: rng.below(4) as u32,
            offset_x: fuzz_f64(rng),
            offset_y: fuzz_f64(rng),
            blur: fuzz_f64(rng),
            color: fuzz_color(rng),
        }
    }

    fn gen_filters(rng: &mut Lcg) -> FiltersRow {
        FiltersRow { steps: (0..rng.below(4)).map(|_| fuzz_filter_step(rng)).collect() }
    }

    fn perturb_filters(r: &mut FiltersRow, rng: &mut Lcg) {
        let _idx = rng.below(r.steps.len().max(1));
        if let Some(s) = r.steps.get_mut(_idx) {
            s.value = fuzz_f64(rng);
        } else {
            r.steps.push(fuzz_filter_step(rng));
        }
    }

    fn fuzz_bg_layer(rng: &mut Lcg) -> BgLayerRow {
        BgLayerRow {
            kind: rng.below(4) as u32,
            color: fuzz_color(rng),
            gradient_ref: rng.below(6) as u32,
            image_ref: rng.below(6) as u32,
            size_kind: rng.below(4) as u32,
            size_x: fuzz_len(rng),
            size_y: fuzz_len(rng),
            position_x: fuzz_axis(rng),
            position_y: fuzz_axis(rng),
            repeat_x: rng.below(4) as u32,
            repeat_y: rng.below(4) as u32,
            clip: rng.below(4) as u32,
            origin: rng.below(4) as u32,
            attachment: rng.below(4) as u32,
        }
    }

    fn gen_bg_layers(rng: &mut Lcg) -> BackgroundLayersRow {
        BackgroundLayersRow { layers: (0..rng.below(4)).map(|_| fuzz_bg_layer(rng)).collect() }
    }

    fn perturb_bg_layers(r: &mut BackgroundLayersRow, rng: &mut Lcg) {
        let _idx = rng.below(r.layers.len().max(1));
        if let Some(l) = r.layers.get_mut(_idx) {
            perturb_len(&mut l.size_x, rng);
        } else {
            r.layers.push(fuzz_bg_layer(rng));
        }
    }

    fn fuzz_track(rng: &mut Lcg, depth: usize) -> GridTrackNode {
        let min = if depth < 2 && rng.below(3) == 0 {
            Some(Box::new(fuzz_track(rng, depth + 1)))
        } else {
            None
        };
        let max = if depth < 2 && rng.below(4) == 0 {
            Some(Box::new(fuzz_track(rng, depth + 1)))
        } else {
            None
        };
        let fit_value = if depth < 2 && rng.below(5) == 0 {
            Some(Box::new(fuzz_track(rng, depth + 1)))
        } else {
            None
        };
        let tracks = if depth < 2 {
            (0..rng.below(3)).map(|_| fuzz_track(rng, depth + 1)).collect()
        } else {
            Vec::new()
        };
        GridTrackNode {
            kind: rng.below(5) as u32,
            unit: rng.below(4) as u32,
            value: fuzz_f64(rng),
            px_term: if rng.below(2) == 0 { None } else { Some(fuzz_f64(rng)) },
            count_kind: rng.below(3) as u32,
            count: rng.below(5) as u32,
            min,
            max,
            fit_value,
            tracks,
            name_ids: (0..rng.below(4)).map(|_| rng.below(6) as u32).collect(),
        }
    }

    fn gen_grid_tracks(rng: &mut Lcg) -> GridTracksRow {
        let tracks = (0..rng.below(3)).map(|_| fuzz_track(rng, 0)).collect();
        let column_tracks = (0..rng.below(2)).map(|_| fuzz_track(rng, 0)).collect();
        let row_tracks = (0..rng.below(2)).map(|_| fuzz_track(rng, 0)).collect();
        let auto_columns = (0..rng.below(2)).map(|_| fuzz_track(rng, 0)).collect();
        let auto_rows = (0..rng.below(2)).map(|_| fuzz_track(rng, 0)).collect();
        GridTracksRow {
            axis: rng.below(2) as u32,
            tracks,
            column_tracks,
            row_tracks,
            auto_flow: rng.below(5) as u32,
            column_start: GridLineRow {
                kind: rng.below(3) as u32,
                value: rng.below(5) as u32,
                name: rng.below(4) as u32,
            },
            column_end: GridLineRow {
                kind: rng.below(3) as u32,
                value: rng.below(5) as u32,
                name: rng.below(4) as u32,
            },
            row_start: GridLineRow {
                kind: rng.below(3) as u32,
                value: rng.below(5) as u32,
                name: rng.below(4) as u32,
            },
            row_end: GridLineRow {
                kind: rng.below(3) as u32,
                value: rng.below(5) as u32,
                name: rng.below(4) as u32,
            },
            grid_flags: rng.below(8) as u32,
            auto_columns,
            auto_rows,
        }
    }

    fn perturb_grid_tracks(r: &mut GridTracksRow, rng: &mut Lcg) {
        match rng.below(3) {
            0 => r.axis = rng.below(2) as u32,
            1 => r.grid_flags = rng.below(8) as u32,
            _ => {
                if let Some(t) = r.tracks.get_mut(0) {
                    t.value = fuzz_f64(rng);
                } else {
                    r.tracks.push(fuzz_track(rng, 0));
                }
            }
        }
    }

    fn gen_text_extras(rng: &mut Lcg) -> TextExtrasRow {
        let border_colors = if rng.below(2) == 0 {
            None
        } else {
            Some([
                fuzz_color(rng),
                fuzz_color(rng),
                fuzz_color(rng),
                fuzz_color(rng),
            ])
        };
        TextExtrasRow {
            has_text_stroke: rng.below(2) == 0,
            text_stroke_width: fuzz_f64(rng),
            text_stroke_color: fuzz_color(rng),
            has_text_fill_color: rng.below(2) == 0,
            text_fill_color: fuzz_color(rng),
            font_variant_numeric_mask: rng.below(16) as u32,
            font_family_id: rng.below(8) as u32,
            font_style: rng.below(4) as u32,
            white_space: rng.below(6) as u32,
            word_break: rng.below(4) as u32,
            overflow_wrap: rng.below(4) as u32,
            flex_basis_kind: rng.below(4) as u32,
            flex_basis_value: fuzz_f64(rng),
            flex_basis_px_term: fuzz_f64(rng),
            border_colors,
        }
    }

    fn perturb_text_extras(r: &mut TextExtrasRow, rng: &mut Lcg) {
        match rng.below(3) {
            0 => r.text_stroke_width = fuzz_f64(rng),
            1 => r.font_family_id = rng.below(8) as u32,
            _ => r.flex_basis_px_term = fuzz_f64(rng),
        }
    }

    fn gen_table_styles(rng: &mut Lcg) -> TableStylesRow {
        TableStylesRow {
            table_layout: rng.below(3) as u32,
            border_collapse: rng.below(3) as u32,
            border_spacing_x: fuzz_len(rng),
            border_spacing_y: fuzz_len(rng),
            border_spacing_count: rng.below(3) as u32,
            caption_side: rng.below(4) as u32,
            empty_cells: rng.below(3) as u32,
        }
    }

    fn perturb_table_styles(r: &mut TableStylesRow, rng: &mut Lcg) {
        perturb_len(&mut r.border_spacing_x, rng);
    }

    fn gen_images(rng: &mut Lcg) -> ImagesRow {
        ImagesRow {
            resource_id: rng.below(8) as u32,
            intrinsic_width: fuzz_f64(rng),
            intrinsic_height: fuzz_f64(rng),
            object_fit: rng.below(5) as u32,
            object_position_x: fuzz_axis(rng),
            object_position_y: fuzz_axis(rng),
        }
    }

    fn perturb_images(r: &mut ImagesRow, rng: &mut Lcg) {
        match rng.below(3) {
            0 => r.intrinsic_width = fuzz_f64(rng),
            1 => r.intrinsic_height = fuzz_f64(rng),
            _ => r.object_position_x.value = fuzz_f64(rng),
        }
        if rng.below(2) == 0 {
            r.resource_id = rng.below(8) as u32;
        }
    }

    fn fuzz_anim_entry(rng: &mut Lcg) -> AnimationEntryRow {
        let easing_stops = (0..rng.below(4)).map(|_| fuzz_f64(rng)).collect();
        AnimationEntryRow {
            entry_kind: rng.below(2) as u32,
            keyframes_ref: rng.below(6) as u32,
            property_id: rng.below(6) as u32,
            duration: fuzz_f64(rng),
            delay: fuzz_f64(rng),
            easing_kind: rng.below(5) as u32,
            easing_keyword: rng.below(4) as u32,
            bezier_x1: fuzz_f64(rng),
            bezier_y1: fuzz_f64(rng),
            bezier_x2: fuzz_f64(rng),
            bezier_y2: fuzz_f64(rng),
            steps_count: rng.below(6) as u32,
            steps_position: rng.below(4) as u32,
            iteration_kind: rng.below(2) as u32,
            iteration_count: fuzz_f64(rng),
            direction: rng.below(4) as u32,
            fill_mode: rng.below(5) as u32,
            play_state: rng.below(3) as u32,
            easing_stops,
        }
    }

    fn gen_animations(rng: &mut Lcg) -> AnimationsRow {
        AnimationsRow { entries: (0..rng.below(3)).map(|_| fuzz_anim_entry(rng)).collect() }
    }

    fn perturb_animations(r: &mut AnimationsRow, rng: &mut Lcg) {
        let _idx = rng.below(r.entries.len().max(1));
        if let Some(e) = r.entries.get_mut(_idx) {
            e.duration = fuzz_f64(rng);
        } else {
            r.entries.push(fuzz_anim_entry(rng));
        }
    }

    fn ref_intern<T: PartialEq>(rows: &mut Vec<T>, row: T) -> u32 {
        for (i, existing) in rows.iter().enumerate() {
            if *existing == row {
                return (i + 1) as u32;
            }
        }
        rows.push(row);
        rows.len() as u32
    }

    macro_rules! check_row_type {
        ($ty:ty, $method:ident, $field:ident, $gen:ident, $perturb:ident, $seed:expr) => {{
            let mut rng = Lcg($seed);
            let mut tables = SideTables::default();
            let mut reference: Vec<$ty> = Vec::new();
            let mut clean_pool: Vec<$ty> = Vec::new();
            for iter in 0..5000 {
                let mut row = if !clean_pool.is_empty() && rng.below(4) != 0 {
                    let mut cloned = clean_pool[rng.below(clean_pool.len())].clone();
                    $perturb(&mut cloned, &mut rng);
                    cloned
                } else {
                    $gen(&mut rng)
                };
                if row == row && (clean_pool.len() < 128 || rng.below(64) == 0) {
                    if clean_pool.len() >= 128 {
                        let idx = rng.below(clean_pool.len());
                        clean_pool[idx] = row.clone();
                    } else {
                        clean_pool.push(row.clone());
                    }
                }
                let expected = ref_intern(&mut reference, row.clone());
                let got = tables.$method(row);
                assert_eq!(got, expected, concat!(stringify!($method), " returned id mismatch"));
                assert_eq!(tables.$field.len(), reference.len());
                if iter % 100 == 99 {
                    let mut lhs_t = SideTables::default();
                    let mut rhs_t = SideTables::default();
                    lhs_t.$field = tables.$field.clone();
                    rhs_t.$field = reference.clone();
                    assert_eq!(
                        serialize_side_tables(&lhs_t),
                        serialize_side_tables(&rhs_t),
                        concat!(stringify!($field), " Vec content mismatch")
                    );
                }
                assert_eq!(tables.row_counts(), [
                    tables.gradients.len(),
                    tables.shadows.len(),
                    tables.transforms.len(),
                    tables.clip_shapes.len(),
                    tables.filters.len(),
                    tables.backdrop_filters.len(),
                    tables.background_layers.len(),
                    tables.grid_tracks.len(),
                    tables.animations.len(),
                    tables.text_extras.len(),
                    tables.table_styles.len(),
                    tables.images.len(),
                ]);
            }
            (tables, reference)
        }};
    }

    macro_rules! check_string_type {
        ($method:ident, $field:ident, $seed:expr) => {{
            let mut rng = Lcg($seed);
            let mut tables = SideTables::default();
            let mut reference: Vec<String> = Vec::new();
            for _ in 0..5000 {
                let value = if !reference.is_empty() && rng.below(3) != 0 {
                    reference[rng.below(reference.len())].clone()
                } else {
                    fuzz_string(&mut rng)
                };
                let expected = ref_intern(&mut reference, value.clone());
                let got = tables.$method(&value);
                assert_eq!(got, expected, concat!(stringify!($method), " returned id mismatch"));
                assert_eq!(tables.$field, reference);
            }
            (tables, reference)
        }};
    }

    #[test]
    fn intern_matches_linear_reference_for_all_17_tables() {
        check_row_type!(GradientRow, intern_gradient, gradients, gen_gradient, perturb_gradient, 0x1001);
        check_row_type!(ShadowsRow, intern_shadows, shadows, gen_shadows, perturb_shadows, 0x1002);
        check_row_type!(TransformRow, intern_transform, transforms, gen_transform, perturb_transform, 0x1003);
        check_row_type!(ClipShapeRow, intern_clip_shape, clip_shapes, gen_clip, perturb_clip, 0x1004);
        check_row_type!(FiltersRow, intern_filters, filters, gen_filters, perturb_filters, 0x1005);
        check_row_type!(FiltersRow, intern_backdrop_filters, backdrop_filters, gen_filters, perturb_filters, 0x1006);
        check_row_type!(
            BackgroundLayersRow,
            intern_background_layers,
            background_layers,
            gen_bg_layers,
            perturb_bg_layers,
            0x1007
        );
        check_row_type!(
            GridTracksRow,
            intern_grid_tracks,
            grid_tracks,
            gen_grid_tracks,
            perturb_grid_tracks,
            0x1008
        );
        check_row_type!(AnimationsRow, intern_animations, animations, gen_animations, perturb_animations, 0x1009);
        check_row_type!(
            TextExtrasRow,
            intern_text_extras,
            text_extras,
            gen_text_extras,
            perturb_text_extras,
            0x100a
        );
        check_row_type!(
            TableStylesRow,
            intern_table_styles,
            table_styles,
            gen_table_styles,
            perturb_table_styles,
            0x100b
        );
        check_row_type!(ImagesRow, intern_images, images, gen_images, perturb_images, 0x100c);
        check_string_type!(intern_resource, resources, 0x2001);
        check_string_type!(intern_font_family, font_families, 0x2002);
        check_string_type!(intern_keyframes, keyframes, 0x2003);
        check_string_type!(intern_property, properties, 0x2004);
        check_string_type!(intern_grid_line_name, grid_line_names, 0x2005);
    }

    fn assert_tables_match_ref(tables: &SideTables, reference: &SideTables) {
        assert_eq!(tables.row_counts(), reference.row_counts());
        assert_eq!(tables.gradients.len(), reference.gradients.len());
        assert_eq!(tables.shadows.len(), reference.shadows.len());
        assert_eq!(tables.transforms.len(), reference.transforms.len());
        assert_eq!(tables.clip_shapes.len(), reference.clip_shapes.len());
        assert_eq!(tables.filters.len(), reference.filters.len());
        assert_eq!(tables.backdrop_filters.len(), reference.backdrop_filters.len());
        assert_eq!(tables.background_layers.len(), reference.background_layers.len());
        assert_eq!(tables.grid_tracks.len(), reference.grid_tracks.len());
        assert_eq!(tables.animations.len(), reference.animations.len());
        assert_eq!(tables.text_extras.len(), reference.text_extras.len());
        assert_eq!(tables.table_styles.len(), reference.table_styles.len());
        assert_eq!(tables.images.len(), reference.images.len());
        assert_eq!(
            serialize_side_tables(tables),
            serialize_side_tables(reference),
            "SST1 bytes differ from reference"
        );
        assert_eq!(tables.resources, reference.resources);
        assert_eq!(tables.font_families, reference.font_families);
        assert_eq!(tables.keyframes, reference.keyframes);
        assert_eq!(tables.properties, reference.properties);
        assert_eq!(tables.grid_line_names, reference.grid_line_names);
    }

    fn random_insert(tables: &mut SideTables, reference: &mut SideTables, rng: &mut Lcg) {
        let pick_table = rng.below(17);
        match pick_table {
            0 => {
                let r = gen_gradient(rng);
                assert_eq!(tables.intern_gradient(r.clone()), ref_intern(&mut reference.gradients, r));
            }
            1 => {
                let r = gen_shadows(rng);
                assert_eq!(tables.intern_shadows(r.clone()), ref_intern(&mut reference.shadows, r));
            }
            2 => {
                let r = gen_transform(rng);
                assert_eq!(tables.intern_transform(r.clone()), ref_intern(&mut reference.transforms, r));
            }
            3 => {
                let r = gen_clip(rng);
                assert_eq!(tables.intern_clip_shape(r.clone()), ref_intern(&mut reference.clip_shapes, r));
            }
            4 => {
                let r = gen_filters(rng);
                assert_eq!(tables.intern_filters(r.clone()), ref_intern(&mut reference.filters, r));
            }
            5 => {
                let r = gen_filters(rng);
                assert_eq!(
                    tables.intern_backdrop_filters(r.clone()),
                    ref_intern(&mut reference.backdrop_filters, r)
                );
            }
            6 => {
                let r = gen_bg_layers(rng);
                assert_eq!(
                    tables.intern_background_layers(r.clone()),
                    ref_intern(&mut reference.background_layers, r)
                );
            }
            7 => {
                let r = gen_grid_tracks(rng);
                assert_eq!(
                    tables.intern_grid_tracks(r.clone()),
                    ref_intern(&mut reference.grid_tracks, r)
                );
            }
            8 => {
                let r = gen_animations(rng);
                assert_eq!(
                    tables.intern_animations(r.clone()),
                    ref_intern(&mut reference.animations, r)
                );
            }
            9 => {
                let r = gen_text_extras(rng);
                assert_eq!(
                    tables.intern_text_extras(r.clone()),
                    ref_intern(&mut reference.text_extras, r)
                );
            }
            10 => {
                let r = gen_table_styles(rng);
                assert_eq!(
                    tables.intern_table_styles(r.clone()),
                    ref_intern(&mut reference.table_styles, r)
                );
            }
            11 => {
                let r = gen_images(rng);
                assert_eq!(tables.intern_images(r.clone()), ref_intern(&mut reference.images, r));
            }
            12 => {
                let s = fuzz_string(rng);
                assert_eq!(tables.intern_resource(&s), ref_intern(&mut reference.resources, s));
            }
            13 => {
                let s = fuzz_string(rng);
                assert_eq!(
                    tables.intern_font_family(&s),
                    ref_intern(&mut reference.font_families, s)
                );
            }
            14 => {
                let s = fuzz_string(rng);
                assert_eq!(tables.intern_keyframes(&s), ref_intern(&mut reference.keyframes, s));
            }
            15 => {
                let s = fuzz_string(rng);
                assert_eq!(tables.intern_property(&s), ref_intern(&mut reference.properties, s));
            }
            _ => {
                let s = fuzz_string(rng);
                assert_eq!(
                    tables.intern_grid_line_name(&s),
                    ref_intern(&mut reference.grid_line_names, s)
                );
            }
        }
        assert_tables_match_ref(tables, reference);
    }

    fn truncate_ref(reference: &mut SideTables, snap: SideTablesSnapshot) {
        reference.gradients.truncate(snap.gradients);
        reference.shadows.truncate(snap.shadows);
        reference.transforms.truncate(snap.transforms);
        reference.clip_shapes.truncate(snap.clip_shapes);
        reference.filters.truncate(snap.filters);
        reference.backdrop_filters.truncate(snap.backdrop_filters);
        reference.background_layers.truncate(snap.background_layers);
        reference.grid_tracks.truncate(snap.grid_tracks);
        reference.animations.truncate(snap.animations);
        reference.text_extras.truncate(snap.text_extras);
        reference.table_styles.truncate(snap.table_styles);
        reference.images.truncate(snap.images);
        reference.resources.truncate(snap.resources);
        reference.font_families.truncate(snap.font_families);
        reference.keyframes.truncate(snap.keyframes);
        reference.properties.truncate(snap.properties);
        reference.grid_line_names.truncate(snap.grid_line_names);
    }

    #[test]
    fn snapshot_restore_2000_step_mixed_sequence_matches_linear_model() {
        let mut rng = Lcg(0x5eed_cafe);
        let mut tables = SideTables::default();
        let mut reference = SideTables::default();
        let mut stack: Vec<SideTablesSnapshot> = Vec::new();

        for step in 0..2000 {
            match rng.below(10) {
                0..=2 => stack.push(tables.snapshot()),
                3..=4 => {
                    let snap = if stack.is_empty() || rng.below(3) == 0 {
                        tables.snapshot()
                    } else {
                        let idx = rng.below(stack.len());
                        stack.swap_remove(idx)
                    };
                    tables.restore(snap);
                    truncate_ref(&mut reference, snap);
                }
                _ => random_insert(&mut tables, &mut reference, &mut rng),
            }
            if step % 97 == 0 {
                let s = fuzz_string(&mut rng);
                tables.properties.push(s.clone());
                reference.properties.push(s);
                assert_tables_match_ref(&tables, &reference);
            }
            assert_tables_match_ref(&tables, &reference);
        }
    }

    #[test]
    fn partial_eq_ignores_intern_index_and_direct_pushes_stay_consistent() {
        let clean_grad = GradientRow {
            kind: 1,
            angle_value: 45.0,
            angle_unit: 1,
            center_x: SideLength::new(10.0, 1),
            center_y: SideLength::unset(),
            end_x: SideLength::unset(),
            end_y: SideLength::unset(),
            shape: 0,
            size_kind: 0,
            size_x: SideLength::unset(),
            size_y: SideLength::unset(),
            stops: vec![GradientStopRow {
                offset: SideLength::new(0.0, 2),
                color: [1.0, 0.0, 0.0, 1.0],
            }],
        };
        let mut interned = SideTables::default();
        assert_eq!(interned.intern_font_family("Arial"), 1);
        assert_eq!(interned.intern_font_family("Comic Sans"), 2);
        assert_eq!(interned.intern_property("opacity"), 1);
        assert_eq!(interned.intern_gradient(clean_grad), 1);

        let mut pushed = SideTables::default();
        pushed.font_families.push("Arial".to_string());
        pushed.font_families.push("Comic Sans".to_string());
        pushed.properties.push("opacity".to_string());
        pushed.gradients.push(interned.gradients[0].clone());

        assert_eq!(interned, pushed);
        assert_eq!(pushed, interned);

        let mut direct = pushed.clone();
        assert_eq!(direct.intern_font_family("Arial"), 1);
        assert_eq!(direct.intern_font_family("Comic Sans"), 2);
        assert_eq!(direct.intern_font_family("Verdana"), 3);
        assert_eq!(direct.font_families.len(), 3);
        assert_eq!(direct.intern_property("opacity"), 1);

        let minus_zero = SideLength::new(-0.0, 0);
        let plus_zero = SideLength::new(0.0, 0);
        assert_eq!(minus_zero.value.to_bits(), plus_zero.value.to_bits());
        let mut a = ImagesRow {
            resource_id: 1,
            intrinsic_width: -0.0,
            intrinsic_height: 2.0,
            object_fit: 0,
            object_position_x: AxisPos::unset(),
            object_position_y: AxisPos::unset(),
        };
        let b = ImagesRow { intrinsic_width: 0.0, ..a.clone() };
        assert_eq!(a.hash64(), b.hash64());
        assert_eq!(a, b);
        a.intrinsic_width = f64::NAN;
        assert_ne!(a, a);
        let mut nan_tables = SideTables::default();
        for expected_id in 1..=64u32 {
            assert_eq!(nan_tables.intern_images(a.clone()), expected_id);
        }
        assert_eq!(nan_tables.images.len(), 64);
    }

    #[test]
    fn sink_string_matches_utf16_reference_bytes_without_temp_vec() {
        let long_ascii = "aB0 !~".repeat(2500);
        let long_non_ascii = "中文😀🚀𠀀\u{0}\u{7f}\u{80}\u{7ff}\u{800}\u{ffff}\u{10000}\u{10ffff}".repeat(700);
        let cases = [
            "",
            "a",
            "plain ascii string 0123456789 ~!@#$%^&*()_+-=[]{};:,./<>?",
            "\0",
            "line\n\t\r\"\\",
            "中文",
            "😀🎨🚀",
            "𠀀𪚥𐀀",
            "\u{7f}\u{80}\u{7ff}\u{800}\u{d7ff}\u{e000}\u{ffff}\u{10000}\u{10ffff}",
            "mixed ascii + 中文 + 😀 + \0 + \u{1} end",
            long_ascii.as_str(),
            long_non_ascii.as_str(),
        ];
        for value in cases {
            let mut sink = Sink::new();
            sink.u8(0xab);
            sink.string(value);
            sink.u32(0x12345678);

            let mut expected = vec![0xab];
            let units: Vec<u16> = value.encode_utf16().collect();
            expected.extend_from_slice(&(units.len() as u32).to_le_bytes());
            for unit in units {
                expected.extend_from_slice(&unit.to_le_bytes());
            }
            expected.extend_from_slice(&0x12345678u32.to_le_bytes());
            assert_eq!(sink.out, expected, "Sink::string mismatch for {value:?}");
        }

        let mut tables = SideTables::default();
        for value in cases {
            tables.intern_font_family(value);
            tables.intern_resource(value);
            tables.intern_keyframes(value);
            tables.intern_property(value);
            tables.intern_grid_line_name(value);
        }
        let bytes = serialize_side_tables(&tables);
        let decoded = decode_side_tables(&bytes).expect("decode SST1");
        assert_eq!(decoded, tables);
    }
}
