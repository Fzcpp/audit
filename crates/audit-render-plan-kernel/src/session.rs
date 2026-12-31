//! Session state and safe Rust input/build API for the render-plan slice.
//!
//! All input tables are copied into session-owned `Vec<u32>` buffers so the
//! wasm ABI never borrows host memory past a call. Output buffers (`items`,
//! `instances`, `batches`) live in the session and are exposed by pointer
//! until the next mutating call.

use crate::pack::{compute_batches, serialize_batches};
#[cfg(not(feature = "abi-v7"))]
use crate::pack::write_instance;
#[cfg(not(feature = "abi-v2"))]
use crate::plan::{build_plan, write_item_matrix_row, write_item_row, PlanError, PlanInput, Viewport};
#[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
use crate::plan::{build_plan_with_side, write_item_matrix_row, write_item_row, PlanError, PlanInput, SideTableView, Viewport};
#[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
use crate::plan::{build_plan_v4, write_item_matrix_row, write_item_row, PlanError, PlanInput, SideTableView, V4Input, Viewport};
#[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
use crate::plan::{build_plan_v5, write_item_matrix_row, write_item_row, PlanError, PlanInput, SideTableView, V4Input, V5Input, Viewport};
#[cfg(all(feature = "abi-v6", not(feature = "abi-v8")))]
use crate::plan::{build_plan_v6, write_item_matrix_row, write_item_row, PlanError, PlanInput, SideTableView, V4Input, V5Input, V6Input, Viewport};
#[cfg(feature = "abi-v8")]
use crate::plan::{build_plan_v8, write_item_matrix_row, write_item_row, PlanError, PlanInput, SideTableView, V4Input, V5Input, V6Input, Viewport, V8Input};
#[cfg(feature = "abi-v2")]
use crate::side_tables::{decode_side_tables, SideTableSet};
use crate::{
    GLYPH_STRIDE_U32, GRADIENT_STOP_STRIDE_U32, GRADIENT_STRIDE_U32, INSTANCE_STRIDE_FLOATS,
    ITEM_MATRIX_STRIDE_FLOATS, ITEM_STRIDE_FLOATS, NODE_STRIDE_U32, RUN_STRIDE_U32,
    STATUS_INVALID_ARGUMENT, STATUS_OK, STATUS_PROTOCOL_ERROR, STATUS_UNSUPPORTED_FEATURE,
    STYLE_STRIDE_U32, TRANSFORM_STRIDE_U32,
};

pub const MAX_NODES: usize = 1_000_000;
pub const MAX_CHILDREN: usize = 4_000_000;
pub const MAX_STYLES: usize = 1_000_000;
pub const MAX_RUNS: usize = 1_000_000;
pub const MAX_GLYPHS: usize = 4_000_000;
pub const MAX_GRADIENTS: usize = 1_000_000;
pub const MAX_GRADIENT_STOPS: usize = 4_000_000;
pub const MAX_TRANSFORMS: usize = 1_000_000;

pub struct RenderSession {
    pub width: f32,
    pub height: f32,
    pub dpr: f32,
    pub scroll_x: f32,
    pub scroll_y: f32,
    pub nodes: Vec<u32>,
    pub children: Vec<u32>,
    pub styles: Vec<u32>,
    pub runs: Vec<u32>,
    pub glyphs: Vec<u32>,
    pub gradients: Vec<u32>,
    pub gradient_stops: Vec<u32>,
    pub transforms: Vec<u32>,
    pub items: Vec<f32>,
    pub item_matrices: Vec<f32>,
    pub instances: Vec<f32>,
    pub batches: Vec<u32>,
    pub grad_table: Vec<f32>,
    pub grad_table_present: bool,
    pub grad_table_width: u32,
    pub grad_table_stop_count: u32,
    pub grad_table_used_texels: u32,
    pub grad_table_version: u32,
    pub item_count: u32,
    pub instance_count: u32,
    pub batch_count: u32,
    pub plan_version: u32,
    pub last_status: u32,
    pub unsupported_feature: u32,
    pub unsupported_node: i32,
    pub protocol_error: &'static str,
    /// Decoded non-canonical UST1 side-table document staged by
    /// `air_render_set_side_tables` (feature `abi-v2`); replaced atomically.
    #[cfg(feature = "abi-v2")]
    pub side_tables: Option<SideTableSet>,
    /// Whether a legacy `set_gradients` call replaced the UST1 gradients
    /// slice after the last `set_side_tables` (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub legacy_gradients_set: bool,
    /// Whether a legacy `set_transforms` call replaced the UST1 transforms
    /// slice after the last `set_side_tables` (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub legacy_transforms_set: bool,
    /// Clip table payload (`width * height * 4` f32) built from the resolved
    /// clip shapes interned during the last successful build (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub clip_table: Vec<f32>,
    #[cfg(feature = "abi-v2")]
    pub clip_table_width: u32,
    #[cfg(feature = "abi-v2")]
    pub clip_table_height: u32,
    /// Draw index map `draw_i -> source item row index` of the last successful
    /// build (feature `abi-v2`); excludes composite markers (BACKDROP_BLUR
    /// items and LAYER_QUAD filter items) mirroring `createDrawRenderPlan`.
    #[cfg(feature = "abi-v2")]
    pub draw_items: Vec<u32>,
    /// Text-shadow output rows (stride 8: `[itemIndex, x, y, blur, r, g, b,
    /// a]`) of the last successful build (feature `abi-v2`).
    #[cfg(feature = "abi-v2")]
    pub text_shadows: Vec<f32>,
    /// Per-node-row `[blendCode, isolationCode]` staged by
    /// `air_render_set_blend` (feature `abi-v4`); empty = all normal / auto.
    #[cfg(feature = "abi-v4")]
    pub blend_rows: Vec<u32>,
    /// Group table rows (stride `GROUP_STRIDE_FLOATS`, feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub groups: Vec<f32>,
    /// Filter-state table rows (stride `FILTER_STATE_STRIDE_FLOATS`, feature
    /// `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub filter_states: Vec<f32>,
    /// Filter step rows (stride `FILTER_STEP_STRIDE_FLOATS`, feature `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub filter_steps: Vec<f32>,
    /// Filter function rows (stride `FILTER_FUNCTION_STRIDE_FLOATS`, feature
    /// `abi-v4`).
    #[cfg(feature = "abi-v4")]
    pub filter_functions: Vec<f32>,
    /// Filter matrix rows (stride `FILTER_MATRIX_STRIDE_FLOATS` = 20, feature
    /// `abi-v9`): one composed colour matrix + offset row per filter-state
    /// descriptor row.
    #[cfg(feature = "abi-v9")]
    pub filter_matrices: Vec<f32>,
    /// Per-step filter matrix rows (stride `FILTER_STEP_MATRIX_STRIDE_FLOATS`
    /// = 16, feature `abi-v11`): one colour matrix + offset row per
    /// filter-step descriptor row (same order and `itemIndex` / `stepIndex`).
    #[cfg(feature = "abi-v11")]
    pub filter_step_matrices: Vec<f32>,
    /// Staged S2d resource rows (stride `s2d::RESOURCE_STRIDE_U32` = 16 u32
    /// words) as passed to `air_render_set_resources` (feature `abi-v5`);
    /// validated on staging and re-validated at build.
    #[cfg(feature = "abi-v5")]
    pub resources: Vec<u32>,
    /// Image-item descriptor rows (stride `s2d::IMAGE_ITEM_STRIDE_FLOATS` =
    /// 12 f32 words) of the last successful build (feature `abi-v5`).
    #[cfg(feature = "abi-v5")]
    pub image_items: Vec<f32>,
    /// Build-wide root font size staged by `air_render_set_context` (feature
    /// `abi-v6`); default 16 px (JS `DEFAULT_ROOT_FONT_SIZE`).
    #[cfg(feature = "abi-v6")]
    pub root_font_size: f32,
    /// Repeating-gradient tile budget staged by `air_render_set_context`
    /// (feature `abi-v6`); default 512, clamped 1..=4096.
    #[cfg(feature = "abi-v6")]
    pub max_gradient_repeat_tiles: u32,
    /// Background-layer info rows (stride `s2f::BG_LAYER_INFO_STRIDE_FLOATS`
    /// = 12 f32 words) of the last successful build (feature `abi-v6`).
    #[cfg(feature = "abi-v6")]
    pub bg_layer_info: Vec<f32>,
    /// Background-layer geometry rows (stride
    /// `bg_geometry::BG_GEOMETRY_STRIDE_FLOATS` = 24 f32 words) of the last
    /// successful build (feature `abi-v10`).
    #[cfg(feature = "abi-v10")]
    pub bg_geometry: Vec<f32>,
    /// Conic procedural-params table (feature `abi-v12`): 16-float header
    /// rows (`bg_conic::BG_CONIC_STRIDE_FLOATS`) each followed by its
    /// 8-float stop rows of the last successful build.
    #[cfg(feature = "abi-v12")]
    pub bg_conic: Vec<f32>,
    /// Per-item instance-range table rows (u32 stride
    /// `s2i::ITEM_INSTANCE_RANGE_STRIDE_U32` = 2: `[instanceStart,
    /// instanceCount]`) of the last successful build (feature `abi-v7`).
    #[cfg(feature = "abi-v7")]
    pub item_instance_ranges: Vec<u32>,
    /// Per-node clip reference box / insets input rows staged by
    /// `air_render_set_clip_refbox` (feature `abi-v8`, stride
    /// `side_tables::CLIP_REFBOX_STRIDE_U32` = 16 u32 words); empty = every
    /// node keeps the clip row's stored `refBox`.
    #[cfg(feature = "abi-v8")]
    pub clip_refbox_rows: Vec<u32>,
}

impl Default for RenderSession {
    fn default() -> Self {
        Self::new()
    }
}

impl RenderSession {
    pub fn new() -> Self {
        RenderSession {
            width: 0.0,
            height: 0.0,
            dpr: 1.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            nodes: Vec::new(),
            children: Vec::new(),
            styles: Vec::new(),
            runs: Vec::new(),
            glyphs: Vec::new(),
            gradients: Vec::new(),
            gradient_stops: Vec::new(),
            transforms: Vec::new(),
            items: Vec::new(),
            item_matrices: Vec::new(),
            instances: Vec::new(),
            batches: Vec::new(),
            grad_table: Vec::new(),
            grad_table_present: false,
            grad_table_width: 0,
            grad_table_stop_count: 0,
            grad_table_used_texels: 0,
            grad_table_version: 0,
            item_count: 0,
            instance_count: 0,
            batch_count: 0,
            plan_version: 0,
            last_status: STATUS_OK,
            unsupported_feature: 0,
            unsupported_node: -1,
            protocol_error: "",
            #[cfg(feature = "abi-v2")]
            side_tables: None,
            #[cfg(feature = "abi-v2")]
            legacy_gradients_set: false,
            #[cfg(feature = "abi-v2")]
            legacy_transforms_set: false,
            #[cfg(feature = "abi-v2")]
            clip_table: Vec::new(),
            #[cfg(feature = "abi-v2")]
            clip_table_width: 0,
            #[cfg(feature = "abi-v2")]
            clip_table_height: 0,
            #[cfg(feature = "abi-v2")]
            draw_items: Vec::new(),
            #[cfg(feature = "abi-v2")]
            text_shadows: Vec::new(),
            #[cfg(feature = "abi-v4")]
            blend_rows: Vec::new(),
            #[cfg(feature = "abi-v4")]
            groups: Vec::new(),
            #[cfg(feature = "abi-v4")]
            filter_states: Vec::new(),
            #[cfg(feature = "abi-v4")]
            filter_steps: Vec::new(),
            #[cfg(feature = "abi-v4")]
            filter_functions: Vec::new(),
            #[cfg(feature = "abi-v9")]
            filter_matrices: Vec::new(),
            #[cfg(feature = "abi-v11")]
            filter_step_matrices: Vec::new(),
            #[cfg(feature = "abi-v5")]
            resources: Vec::new(),
            #[cfg(feature = "abi-v5")]
            image_items: Vec::new(),
            #[cfg(feature = "abi-v6")]
            root_font_size: crate::s2f::DEFAULT_ROOT_FONT_SIZE as f32,
            #[cfg(feature = "abi-v6")]
            max_gradient_repeat_tiles: crate::s2f::DEFAULT_MAX_GRADIENT_REPEAT_TILES,
            #[cfg(feature = "abi-v6")]
            bg_layer_info: Vec::new(),
            #[cfg(feature = "abi-v10")]
            bg_geometry: Vec::new(),
            #[cfg(feature = "abi-v12")]
            bg_conic: Vec::new(),
            #[cfg(feature = "abi-v7")]
            item_instance_ranges: Vec::new(),
            #[cfg(feature = "abi-v8")]
            clip_refbox_rows: Vec::new(),
        }
    }

    pub fn set_viewport(
        &mut self,
        width: f32,
        height: f32,
        dpr: f32,
        scroll_x: f32,
        scroll_y: f32,
    ) -> u32 {
        self.width = width;
        self.height = height;
        self.dpr = dpr;
        self.scroll_x = scroll_x;
        self.scroll_y = scroll_y;
        STATUS_OK
    }

    pub fn set_tree(&mut self, nodes: &[u32], children: &[u32]) -> u32 {
        if nodes.len() % NODE_STRIDE_U32 != 0 {
            return STATUS_INVALID_ARGUMENT;
        }
        if nodes.len() / NODE_STRIDE_U32 > MAX_NODES || children.len() > MAX_CHILDREN {
            return STATUS_INVALID_ARGUMENT;
        }
        self.nodes.clear();
        self.nodes.extend_from_slice(nodes);
        self.children.clear();
        self.children.extend_from_slice(children);
        STATUS_OK
    }

    pub fn set_styles(&mut self, rows: &[u32]) -> u32 {
        if rows.len() % STYLE_STRIDE_U32 != 0 || rows.len() / STYLE_STRIDE_U32 > MAX_STYLES {
            return STATUS_INVALID_ARGUMENT;
        }
        self.styles.clear();
        self.styles.extend_from_slice(rows);
        STATUS_OK
    }

    /// Replace the style rows from a borrowed slice with a single copy into
    /// `self.styles` (no intermediate staging `Vec`). Used by the `abi-v3`
    /// handoff segment consumer `air_render_set_styles_from_segment`; the
    /// previous rows stay untouched on validation failure.
    #[cfg(feature = "abi-v3")]
    pub fn set_styles_from_slice(&mut self, rows: &[u32]) -> u32 {
        if rows.len() % STYLE_STRIDE_U32 != 0 || rows.len() / STYLE_STRIDE_U32 > MAX_STYLES {
            return STATUS_INVALID_ARGUMENT;
        }
        self.styles.clear();
        self.styles.extend_from_slice(rows);
        STATUS_OK
    }

    pub fn set_text(&mut self, runs: &[u32], glyphs: &[u32]) -> u32 {
        if runs.len() % RUN_STRIDE_U32 != 0
            || glyphs.len() % GLYPH_STRIDE_U32 != 0
            || runs.len() / RUN_STRIDE_U32 > MAX_RUNS
            || glyphs.len() / GLYPH_STRIDE_U32 > MAX_GLYPHS
        {
            return STATUS_INVALID_ARGUMENT;
        }
        self.runs.clear();
        self.runs.extend_from_slice(runs);
        self.glyphs.clear();
        self.glyphs.extend_from_slice(glyphs);
        STATUS_OK
    }

    pub fn set_gradients(&mut self, rows: &[u32], stops: &[u32]) -> u32 {
        if rows.len() % GRADIENT_STRIDE_U32 != 0
            || stops.len() % GRADIENT_STOP_STRIDE_U32 != 0
            || rows.len() / GRADIENT_STRIDE_U32 > MAX_GRADIENTS
            || stops.len() / GRADIENT_STOP_STRIDE_U32 > MAX_GRADIENT_STOPS
        {
            return STATUS_INVALID_ARGUMENT;
        }
        self.gradients.clear();
        self.gradients.extend_from_slice(rows);
        self.gradient_stops.clear();
        self.gradient_stops.extend_from_slice(stops);
        #[cfg(feature = "abi-v2")]
        {
            self.legacy_gradients_set = true;
        }
        STATUS_OK
    }

    pub fn set_transforms(&mut self, rows: &[u32]) -> u32 {
        if rows.len() % TRANSFORM_STRIDE_U32 != 0 || rows.len() / TRANSFORM_STRIDE_U32 > MAX_TRANSFORMS {
            return STATUS_INVALID_ARGUMENT;
        }
        self.transforms.clear();
        self.transforms.extend_from_slice(rows);
        #[cfg(feature = "abi-v2")]
        {
            self.legacy_transforms_set = true;
        }
        STATUS_OK
    }

    /// Stage a complete non-canonical UST1 v1 side-table stream (12 tables +
    /// string pool + FNV-1a checksum) decoded atomically through `audit-ust1`
    /// (feature `abi-v2`). Replaces all side-table slices and clears any legacy
    /// `set_gradients` / `set_transforms` override. Canonical streams and any
    /// malformed stream are rejected fail-closed without modifying session
    /// side tables; the diagnostic code lands in `protocol_error`.
    #[cfg(feature = "abi-v2")]
    pub fn set_side_tables(&mut self, words: &[u32]) -> u32 {
        match decode_side_tables(words) {
            Ok(set) => {
                self.side_tables = Some(set);
                self.legacy_gradients_set = false;
                self.legacy_transforms_set = false;
                self.gradients.clear();
                self.gradient_stops.clear();
                self.transforms.clear();
                self.protocol_error = "";
                STATUS_OK
            }
            Err(code) => {
                self.protocol_error = code;
                STATUS_PROTOCOL_ERROR
            }
        }
    }

    /// Stage the build-wide gradient context (feature `abi-v6`):
    /// `root_font_size` (CSS px; finite and `>= 0`, otherwise
    /// `STATUS_INVALID_ARGUMENT` with the previous context untouched) and
    /// `max_gradient_repeat_tiles` (`0` restores the default 512; values
    /// above 4096 clamp to 4096). The element font size comes from the style
    /// row and the viewport from `air_render_set_viewport`.
    #[cfg(feature = "abi-v6")]
    pub fn set_context(&mut self, root_font_size: f32, max_gradient_repeat_tiles: u32) -> u32 {
        if !root_font_size.is_finite() || root_font_size < 0.0 {
            return STATUS_INVALID_ARGUMENT;
        }
        let tiles = if max_gradient_repeat_tiles == 0 {
            crate::s2f::DEFAULT_MAX_GRADIENT_REPEAT_TILES
        } else {
            max_gradient_repeat_tiles.min(crate::s2f::MAX_GRADIENT_REPEAT_TILES)
        };
        self.root_font_size = root_font_size;
        self.max_gradient_repeat_tiles = tiles;
        STATUS_OK
    }

    /// Stage per-node-row `[blendCode, isolationCode]` blend rows (feature
    /// `abi-v4`). `rows` must hold `node_count` pairs (or be empty to clear);
    /// a mismatched row count fails closed with `blend-row-count-invalid`,
    /// out-of-range codes with `blend-row-invalid` (`STATUS_PROTOCOL_ERROR`,
    /// previous rows untouched).
    #[cfg(feature = "abi-v4")]
    pub fn set_blend(&mut self, rows: &[u32]) -> u32 {
        if rows.len() % crate::BLEND_STRIDE_U32 != 0 {
            self.protocol_error = "blend-row-count-invalid";
            return STATUS_PROTOCOL_ERROR;
        }
        let row_count = rows.len() / crate::BLEND_STRIDE_U32;
        let node_count = self.nodes.len() / NODE_STRIDE_U32;
        if row_count != 0 && row_count != node_count {
            self.protocol_error = "blend-row-count-invalid";
            return STATUS_PROTOCOL_ERROR;
        }
        for pair in rows.chunks_exact(crate::BLEND_STRIDE_U32) {
            if pair[0] > crate::BLEND_CODE_MAX || pair[1] > crate::ISOLATION_CODE_ISOLATE {
                self.protocol_error = "blend-row-invalid";
                return STATUS_PROTOCOL_ERROR;
            }
        }
        self.blend_rows.clear();
        self.blend_rows.extend_from_slice(rows);
        self.protocol_error = "";
        STATUS_OK
    }

    /// Stage S2d resource rows (stride `s2d::RESOURCE_STRIDE_U32` = 16 u32
    /// words; feature `abi-v5`). Replaces the staged rows atomically on
    /// success; malformed rows (`resource-row-invalid` / `resource-duplicate`)
    /// or more than `s2d::MAX_RESOURCES` rows (`resource-limit-exceeded`) fail
    /// closed with `STATUS_PROTOCOL_ERROR` and leave the previous rows
    /// untouched.
    #[cfg(feature = "abi-v5")]
    pub fn set_resources(&mut self, rows: &[u32]) -> u32 {
        if let Err(code) = crate::s2d::validate_resources(rows) {
            self.protocol_error = code;
            return STATUS_PROTOCOL_ERROR;
        }
        self.resources.clear();
        self.resources.extend_from_slice(rows);
        self.protocol_error = "";
        STATUS_OK
    }

    /// Stage per-node clip reference box / insets rows (stride
    /// `side_tables::CLIP_REFBOX_STRIDE_U32` = 16 u32 words; feature
    /// `abi-v8`). `rows` must hold `node_count` rows (or be empty to clear);
    /// each row is `[kind, borderBox x/y/w/h, border insets t/r/b/l, padding
    /// insets t/r/b/l, reserved x3]` with floats as f32 bit patterns. A
    /// mismatched row count fails closed with `clip-refbox-row-count-invalid`;
    /// an unknown kind (`> 5`), non-zero reserved word or non-finite float
    /// fails closed with `clip-refbox-invalid` (`STATUS_PROTOCOL_ERROR`,
    /// previous rows untouched). Rows are re-validated at build time.
    #[cfg(feature = "abi-v8")]
    pub fn set_clip_refbox(&mut self, rows: &[u32]) -> u32 {
        let node_count = self.nodes.len() / NODE_STRIDE_U32;
        if let Err(code) = crate::side_tables::validate_clip_refbox_rows(rows, node_count) {
            self.protocol_error = code;
            return STATUS_PROTOCOL_ERROR;
        }
        self.clip_refbox_rows.clear();
        self.clip_refbox_rows.extend_from_slice(rows);
        self.protocol_error = "";
        STATUS_OK
    }

    fn clear_grad_table(&mut self) {
        self.grad_table.clear();
        self.grad_table_present = false;
        self.grad_table_width = 0;
        self.grad_table_stop_count = 0;
        self.grad_table_used_texels = 0;
        self.grad_table_version = 0;
    }

    fn fail(&mut self, status: u32, feature: u32, node: i32, protocol_error: &'static str) -> u32 {
        self.items.clear();
        self.item_matrices.clear();
        self.instances.clear();
        self.batches.clear();
        self.item_count = 0;
        self.instance_count = 0;
        self.batch_count = 0;
        self.clear_grad_table();
        #[cfg(feature = "abi-v2")]
        {
            self.clip_table.clear();
            self.clip_table_width = 0;
            self.clip_table_height = 0;
            self.draw_items.clear();
            self.text_shadows.clear();
        }
        #[cfg(feature = "abi-v4")]
        {
            self.groups.clear();
            self.filter_states.clear();
            self.filter_steps.clear();
            self.filter_functions.clear();
        }
        #[cfg(feature = "abi-v9")]
        {
            self.filter_matrices.clear();
        }
        #[cfg(feature = "abi-v11")]
        {
            self.filter_step_matrices.clear();
        }
        #[cfg(feature = "abi-v5")]
        {
            self.image_items.clear();
        }
        #[cfg(feature = "abi-v6")]
        {
            self.bg_layer_info.clear();
        }
        #[cfg(feature = "abi-v10")]
        {
            self.bg_geometry.clear();
        }
        #[cfg(feature = "abi-v12")]
        {
            self.bg_conic.clear();
        }
        #[cfg(feature = "abi-v7")]
        {
            self.item_instance_ranges.clear();
        }
        self.last_status = status;
        self.unsupported_feature = feature;
        self.unsupported_node = node;
        self.protocol_error = protocol_error;
        status
    }

    /// Build items, packed instances and default-options batches from the
    /// staged input tables. On any error outputs are cleared (fail-closed)
    /// and the failure is recorded in `last_status` / `unsupported_*`.
    pub fn build(&mut self) -> u32 {
        let viewport = Viewport {
            width: self.width as f64,
            height: self.height as f64,
            dpr: self.dpr as f64,
            scroll_x: self.scroll_x as f64,
            scroll_y: self.scroll_y as f64,
        };
        let input = PlanInput {
            viewport,
            nodes: &self.nodes,
            children: &self.children,
            styles: &self.styles,
            runs: &self.runs,
            glyphs: &self.glyphs,
            gradients: &self.gradients,
            gradient_stops: &self.gradient_stops,
            transforms: &self.transforms,
        };
        #[cfg(all(feature = "abi-v4", not(feature = "abi-v5")))]
        let build_result = {
            let side_view = self.side_tables.as_ref().map(|tables| SideTableView {
                ust1: tables,
                use_ust1_gradients: !self.legacy_gradients_set,
                use_ust1_transforms: !self.legacy_transforms_set,
            });
            let v4 = V4Input {
                blend_rows: &self.blend_rows,
            };
            build_plan_v4(&input, side_view.as_ref(), Some(&v4))
        };
        #[cfg(all(feature = "abi-v5", not(feature = "abi-v6")))]
        let build_result = {
            let side_view = self.side_tables.as_ref().map(|tables| SideTableView {
                ust1: tables,
                use_ust1_gradients: !self.legacy_gradients_set,
                use_ust1_transforms: !self.legacy_transforms_set,
            });
            let v4 = V4Input {
                blend_rows: &self.blend_rows,
            };
            let v5 = V5Input {
                resources: &self.resources,
            };
            build_plan_v5(&input, side_view.as_ref(), Some(&v4), Some(&v5))
        };
        #[cfg(all(feature = "abi-v6", not(feature = "abi-v8")))]
        let build_result = {
            let side_view = self.side_tables.as_ref().map(|tables| SideTableView {
                ust1: tables,
                use_ust1_gradients: !self.legacy_gradients_set,
                use_ust1_transforms: !self.legacy_transforms_set,
            });
            let v4 = V4Input {
                blend_rows: &self.blend_rows,
            };
            let v5 = V5Input {
                resources: &self.resources,
            };
            let v6 = V6Input {
                root_font_size: self.root_font_size as f64,
                max_gradient_repeat_tiles: self.max_gradient_repeat_tiles,
            };
            build_plan_v6(&input, side_view.as_ref(), Some(&v4), Some(&v5), Some(&v6))
        };
        #[cfg(feature = "abi-v8")]
        let build_result = {
            let side_view = self.side_tables.as_ref().map(|tables| SideTableView {
                ust1: tables,
                use_ust1_gradients: !self.legacy_gradients_set,
                use_ust1_transforms: !self.legacy_transforms_set,
            });
            let v4 = V4Input {
                blend_rows: &self.blend_rows,
            };
            let v5 = V5Input {
                resources: &self.resources,
            };
            let v6 = V6Input {
                root_font_size: self.root_font_size as f64,
                max_gradient_repeat_tiles: self.max_gradient_repeat_tiles,
            };
            let v8 = V8Input {
                clip_refbox_rows: &self.clip_refbox_rows,
            };
            build_plan_v8(
                &input,
                side_view.as_ref(),
                Some(&v4),
                Some(&v5),
                Some(&v6),
                Some(&v8),
            )
        };
        #[cfg(all(feature = "abi-v2", not(feature = "abi-v4")))]
        let build_result = {
            let side_view = self.side_tables.as_ref().map(|tables| SideTableView {
                ust1: tables,
                use_ust1_gradients: !self.legacy_gradients_set,
                use_ust1_transforms: !self.legacy_transforms_set,
            });
            build_plan_with_side(&input, side_view.as_ref())
        };
        #[cfg(not(feature = "abi-v2"))]
        let build_result = build_plan(&input);
        let output = match build_result {
            Ok(output) => output,
            Err(PlanError::Protocol(msg)) => {
                return self.fail(STATUS_PROTOCOL_ERROR, 0, -1, msg);
            }
            Err(PlanError::Unsupported { feature, node }) => {
                return self.fail(STATUS_UNSUPPORTED_FEATURE, feature, node, "");
            }
        };
        #[cfg(feature = "abi-v2")]
        let clip_table = output.clip_table;
        #[cfg(feature = "abi-v2")]
        let draw_items = output.draw_items;
        #[cfg(feature = "abi-v2")]
        let text_shadows = output.text_shadows;
        #[cfg(feature = "abi-v4")]
        let groups = output.groups;
        #[cfg(feature = "abi-v4")]
        let filter_states = output.filter_states;
        #[cfg(feature = "abi-v4")]
        let filter_steps = output.filter_steps;
        #[cfg(feature = "abi-v4")]
        let filter_functions = output.filter_functions;
        #[cfg(feature = "abi-v9")]
        let filter_matrices = output.filter_matrices;
        #[cfg(feature = "abi-v11")]
        let filter_step_matrices = output.filter_step_matrices;
        #[cfg(feature = "abi-v5")]
        let image_items = output.image_items;
        #[cfg(feature = "abi-v6")]
        let bg_layer_info = output.bg_layer_info;
        #[cfg(feature = "abi-v10")]
        let bg_geometry = output.bg_geometry;
        #[cfg(feature = "abi-v12")]
        let bg_conic = output.bg_conic;
        let items = output.items;

        let mut item_table: Vec<f32> = Vec::with_capacity(items.len() * ITEM_STRIDE_FLOATS);
        let mut matrix_table: Vec<f32> =
            Vec::with_capacity(items.len() * ITEM_MATRIX_STRIDE_FLOATS);
        for item in &items {
            write_item_row(item, &mut item_table);
            write_item_matrix_row(item, &mut matrix_table);
        }

        #[cfg(feature = "abi-v7")]
        let s2i_stream = crate::s2i::expand_stream(
            &items,
            output.grad_table.as_ref(),
            &output.s2i,
        );
        #[cfg(feature = "abi-v7")]
        let instances: Vec<f32> = s2i_stream.instances;
        #[cfg(not(feature = "abi-v7"))]
        let instances: Vec<f32> = {
            let mut buffer = vec![0.0; items.len() * INSTANCE_STRIDE_FLOATS];
            for (i, item) in items.iter().enumerate() {
                write_instance(&mut buffer, i, item);
            }
            buffer
        };

        let batches = compute_batches(&instances);
        let mut batch_table: Vec<u32> = Vec::with_capacity(batches.len() * crate::BATCH_STRIDE_U32);
        serialize_batches(&batches, &mut batch_table);

        self.items = item_table;
        self.item_matrices = matrix_table;
        self.instance_count = (instances.len() / INSTANCE_STRIDE_FLOATS) as u32;
        self.instances = instances;
        self.batches = batch_table;
        self.item_count = items.len() as u32;
        self.batch_count = batches.len() as u32;
        #[cfg(feature = "abi-v7")]
        {
            self.item_instance_ranges = s2i_stream.ranges;
        }
        #[cfg(feature = "abi-v7")]
        let grad_table_out = s2i_stream.grad_table;
        #[cfg(not(feature = "abi-v7"))]
        let grad_table_out = output.grad_table;
        match grad_table_out {
            Some(table) => {
                self.grad_table = table.data;
                self.grad_table_present = true;
                self.grad_table_width = table.width;
                self.grad_table_stop_count = table.stop_count;
                self.grad_table_used_texels = table.used_texels;
                self.grad_table_version = table.version;
            }
            None => self.clear_grad_table(),
        }
        #[cfg(feature = "abi-v2")]
        {
            match clip_table {
                Some(table) => {
                    self.clip_table = table.data;
                    self.clip_table_width = table.width;
                    self.clip_table_height = table.height;
                }
                None => {
                    self.clip_table.clear();
                    self.clip_table_width = 0;
                    self.clip_table_height = 0;
                }
            }
            self.draw_items = draw_items;
            self.text_shadows = text_shadows;
        }
        #[cfg(feature = "abi-v4")]
        {
            self.groups = groups;
            self.filter_states = filter_states;
            self.filter_steps = filter_steps;
            self.filter_functions = filter_functions;
        }
        #[cfg(feature = "abi-v9")]
        {
            self.filter_matrices = filter_matrices;
        }
        #[cfg(feature = "abi-v11")]
        {
            self.filter_step_matrices = filter_step_matrices;
        }
        #[cfg(feature = "abi-v5")]
        {
            self.image_items = image_items;
        }
        #[cfg(feature = "abi-v6")]
        {
            self.bg_layer_info = bg_layer_info;
        }
        #[cfg(feature = "abi-v10")]
        {
            self.bg_geometry = bg_geometry;
        }
        #[cfg(feature = "abi-v12")]
        {
            self.bg_conic = bg_conic;
        }
        self.plan_version = self.plan_version.wrapping_add(1);
        self.last_status = STATUS_OK;
        self.unsupported_feature = 0;
        self.unsupported_node = -1;
        self.protocol_error = "";
        STATUS_OK
    }
}
