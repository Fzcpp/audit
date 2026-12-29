//! Shared HIT1 blob builder and helpers for the audit-hit-kernel Rust tests.

#![allow(dead_code)]

use audit_hit_kernel::{
    HIT1_AUX_NONE, HIT1_BOX_STRIDE_U32, HIT1_FLAG_HAS_TRANSFORMS, HIT1_HEADER_WORDS, HIT1_MAGIC,
    HIT1_NODE_STRIDE_U32, HIT1_STYLE_STRIDE_U32, HIT1_TRANSFORM_STRIDE_U32, HIT1_VERSION,
    NODE_FLAG_TEXT,
};

pub fn f32_bits(value: f32) -> u32 {
    if value == 0.0 {
        0
    } else {
        value.to_bits()
    }
}

#[derive(Clone, Debug)]
pub struct StyleSpec {
    pub rev: u32,
    pub display: u32,
    pub position: u32,
    pub overflow: u32,
    pub overflow_x: u32,
    pub overflow_y: u32,
    pub z_kind: u32,
    pub z_index: i32,
    pub opacity_kind: u32,
    pub opacity: f32,
    pub visibility: u32,
    pub pointer_events: u32,
    pub radius: [f32; 4],
    pub transform_ref: u32,
    pub display_override: u32,
    pub text_overflow: u32,
    pub vertical_align_unit: u32,
    pub vertical_align_value: u32,
    pub transform_pct_flags: u32,
}

impl StyleSpec {
    /// Default computed style row (block, static, visible, auto, z=0,
    /// opacity=1, no radius, no transform ref).
    pub fn computed() -> StyleSpec {
        StyleSpec {
            rev: 0,
            display: 2,
            position: 1,
            overflow: 1,
            overflow_x: 1,
            overflow_y: 1,
            z_kind: 1,
            z_index: 0,
            opacity_kind: 1,
            opacity: 1.0,
            visibility: 0,
            pointer_events: 0,
            radius: [0.0; 4],
            transform_ref: 0,
            display_override: 0,
            text_overflow: 0,
            vertical_align_unit: 0,
            vertical_align_value: 0,
            transform_pct_flags: 0,
        }
    }

    pub fn to_words(&self) -> [u32; 128] {
        let mut w = [0u32; 128];
        w[0] = self.rev;
        w[1] = self.display;
        w[2] = self.position;
        w[4] = self.overflow;
        w[5] = self.overflow_x;
        w[6] = self.overflow_y;
        w[81] = self.z_kind;
        w[82] = self.z_index as u32;
        w[83] = self.opacity_kind;
        w[84] = f32_bits(self.opacity);
        w[87] = self.visibility;
        w[88] = self.pointer_events;
        for i in 0..4 {
            w[101 + i] = f32_bits(self.radius[i]);
        }
        w[110] = self.transform_ref;
        if self.rev == 1 {
            w[120] = self.display_override;
            w[121] = self.text_overflow;
            w[122] = self.vertical_align_unit;
            w[123] = self.vertical_align_value;
            w[124] = 0;
            w[125] = self.transform_pct_flags;
        }
        w
    }
}

#[derive(Clone, Debug)]
pub struct TransformSpec {
    pub matrix: [f32; 6],
    pub pct_w: [f32; 2],
    pub pct_h: [f32; 2],
    pub flags: u32,
    pub origin_x: (u32, f32),
    pub origin_y: (u32, f32),
    pub baked: [f32; 2],
}

impl TransformSpec {
    /// Per-node transform (ORIGIN_PRESENT) with the default 50% 50% origin.
    pub fn origin(matrix: [f32; 6]) -> TransformSpec {
        TransformSpec {
            matrix,
            pct_w: [0.0, 0.0],
            pct_h: [0.0, 0.0],
            flags: 1,
            origin_x: (0, 0.0),
            origin_y: (0, 0.0),
            baked: [0.0, 0.0],
        }
    }

    /// Scene-graph localMatrix chain step (ORIGIN_PRESENT clear).
    pub fn local_matrix(matrix: [f32; 6]) -> TransformSpec {
        TransformSpec {
            matrix,
            pct_w: [0.0, 0.0],
            pct_h: [0.0, 0.0],
            flags: 0,
            origin_x: (0, 0.0),
            origin_y: (0, 0.0),
            baked: [0.0, 0.0],
        }
    }

    pub fn with_origin(mut self, x: (u32, f32), y: (u32, f32)) -> Self {
        self.flags |= 1;
        self.origin_x = x;
        self.origin_y = y;
        self
    }

    pub fn with_pct(mut self, wx: f32, wy: f32, hx: f32, hy: f32) -> Self {
        self.pct_w = [wx, wy];
        self.pct_h = [hx, hy];
        self
    }

    pub fn with_baked(mut self, bx: f32, by: f32) -> Self {
        self.flags |= 2;
        self.baked = [bx, by];
        self
    }

    pub fn to_row(&self) -> [u32; 20] {
        let mut r = [0u32; 20];
        for i in 0..6 {
            r[i] = f32_bits(self.matrix[i]);
        }
        r[6] = f32_bits(self.pct_w[0]);
        r[7] = f32_bits(self.pct_w[1]);
        r[8] = f32_bits(self.pct_h[0]);
        r[9] = f32_bits(self.pct_h[1]);
        r[10] = self.flags;
        r[11] = self.origin_x.0;
        r[12] = f32_bits(self.origin_x.1);
        r[13] = self.origin_y.0;
        r[14] = f32_bits(self.origin_y.1);
        r[15] = f32_bits(self.baked[0]);
        r[16] = f32_bits(self.baked[1]);
        r
    }
}

#[derive(Clone, Debug)]
pub struct BoxSpec {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub clip: Option<[f32; 4]>,
}

impl BoxSpec {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> BoxSpec {
        BoxSpec {
            x,
            y,
            w,
            h,
            clip: None,
        }
    }

    pub fn with_clip(mut self, x: f32, y: f32, w: f32, h: f32) -> BoxSpec {
        self.clip = Some([x, y, w, h]);
        self
    }
}

#[derive(Clone, Debug)]
pub struct NodeSpec {
    pub parent: Option<usize>,
    pub node_id: i32,
    pub kind: u32,
    pub flags: u32,
    pub style_row: Option<usize>,
    pub transform_row: Option<usize>,
    pub boxes: Vec<BoxSpec>,
}

impl NodeSpec {
    pub fn element(node_id: i32) -> NodeSpec {
        NodeSpec {
            parent: None,
            node_id,
            kind: 0,
            flags: 0,
            style_row: None,
            transform_row: None,
            boxes: Vec::new(),
        }
    }

    pub fn text(node_id: i32) -> NodeSpec {
        NodeSpec {
            parent: None,
            node_id,
            kind: 1,
            flags: NODE_FLAG_TEXT,
            style_row: None,
            transform_row: None,
            boxes: Vec::new(),
        }
    }

    pub fn document(node_id: i32) -> NodeSpec {
        NodeSpec {
            parent: None,
            node_id,
            kind: 2,
            flags: 0,
            style_row: None,
            transform_row: None,
            boxes: Vec::new(),
        }
    }

    pub fn comment(node_id: i32) -> NodeSpec {
        NodeSpec {
            parent: None,
            node_id,
            kind: 3,
            flags: 0,
            style_row: None,
            transform_row: None,
            boxes: Vec::new(),
        }
    }

    pub fn parent(mut self, parent: usize) -> Self {
        self.parent = Some(parent);
        self
    }

    pub fn style(mut self, row: usize) -> Self {
        self.style_row = Some(row);
        self
    }

    pub fn transform(mut self, row: usize) -> Self {
        self.transform_row = Some(row);
        self
    }

    pub fn flags(mut self, flags: u32) -> Self {
        self.flags = flags;
        self
    }

    pub fn box_rect(mut self, x: f32, y: f32, w: f32, h: f32) -> Self {
        self.boxes.push(BoxSpec::new(x, y, w, h));
        self
    }

    pub fn box_spec(mut self, spec: BoxSpec) -> Self {
        self.boxes.push(spec);
        self
    }
}

pub struct Built {
    pub words: Vec<u32>,
    pub node_offset: usize,
    pub child_offset: usize,
    pub style_offset: usize,
    pub box_offset: usize,
    pub transform_offset: usize,
    pub node_count: usize,
    pub child_count: usize,
    pub style_count: usize,
    pub box_count: usize,
    pub transform_count: usize,
}

impl Built {
    pub fn node_word(&self, node: usize, word: usize) -> usize {
        self.node_offset + node * HIT1_NODE_STRIDE_U32 + word
    }

    pub fn box_word(&self, box_row: usize, word: usize) -> usize {
        self.box_offset + box_row * HIT1_BOX_STRIDE_U32 + word
    }

    pub fn style_word(&self, style: usize, word: usize) -> usize {
        self.style_offset + style * HIT1_STYLE_STRIDE_U32 + word
    }

    pub fn transform_word(&self, transform: usize, word: usize) -> usize {
        self.transform_offset + transform * HIT1_TRANSFORM_STRIDE_U32 + word
    }
}

#[derive(Default)]
pub struct SceneBuilder {
    pub nodes: Vec<NodeSpec>,
    pub styles: Vec<StyleSpec>,
    pub transforms: Vec<TransformSpec>,
}

impl SceneBuilder {
    pub fn new() -> SceneBuilder {
        SceneBuilder::default()
    }

    pub fn style(&mut self, spec: StyleSpec) -> usize {
        self.styles.push(spec);
        self.styles.len() - 1
    }

    pub fn transform(&mut self, spec: TransformSpec) -> usize {
        self.transforms.push(spec);
        self.transforms.len() - 1
    }

    pub fn node(&mut self, spec: NodeSpec) -> usize {
        self.nodes.push(spec);
        self.nodes.len() - 1
    }

    pub fn build(&self) -> Built {
        let n = self.nodes.len();
        let mut child_lists: Vec<Vec<usize>> = vec![Vec::new(); n];
        for (i, node) in self.nodes.iter().enumerate() {
            if let Some(p) = node.parent {
                child_lists[p].push(i);
            }
        }
        let mut children: Vec<u32> = Vec::new();
        let mut child_start = vec![0usize; n];
        let mut child_count = vec![0usize; n];
        for (i, list) in child_lists.iter().enumerate() {
            child_start[i] = children.len();
            child_count[i] = list.len();
            for &c in list {
                children.push(c as u32);
            }
        }
        let mut box_rows: Vec<Vec<u32>> = Vec::new();
        let mut box_start = vec![0usize; n];
        let mut box_count = vec![0usize; n];
        for (i, node) in self.nodes.iter().enumerate() {
            box_start[i] = box_rows.len();
            box_count[i] = node.boxes.len();
            for (k, b) in node.boxes.iter().enumerate() {
                let mut r = [0u32; HIT1_BOX_STRIDE_U32];
                r[0] = i as u32;
                r[1] = k as u32;
                if b.clip.is_some() {
                    r[2] = 1;
                }
                r[4] = f32_bits(b.x);
                r[5] = f32_bits(b.y);
                r[6] = f32_bits(b.w);
                r[7] = f32_bits(b.h);
                if let Some([cx, cy, cw, ch]) = b.clip {
                    r[8] = f32_bits(cx);
                    r[9] = f32_bits(cy);
                    r[10] = f32_bits(cw);
                    r[11] = f32_bits(ch);
                }
                box_rows.push(r.to_vec());
            }
        }

        let node_offset = HIT1_HEADER_WORDS;
        let child_offset_raw = node_offset + n * HIT1_NODE_STRIDE_U32;
        let style_offset_raw = child_offset_raw + children.len();
        let box_offset_raw = style_offset_raw + self.styles.len() * HIT1_STYLE_STRIDE_U32;
        let transform_offset_raw = box_offset_raw + box_rows.len() * HIT1_BOX_STRIDE_U32;
        let total = transform_offset_raw + self.transforms.len() * HIT1_TRANSFORM_STRIDE_U32;

        let mut words = vec![0u32; total];
        let node_offset = node_offset;
        let child_offset = if children.is_empty() { 0 } else { child_offset_raw };
        let style_offset = if self.styles.is_empty() { 0 } else { style_offset_raw };
        let box_offset = if box_rows.is_empty() { 0 } else { box_offset_raw };
        let transform_offset = if self.transforms.is_empty() {
            0
        } else {
            transform_offset_raw
        };

        words[0] = HIT1_MAGIC;
        words[1] = HIT1_VERSION;
        words[2] = if self.transforms.is_empty() {
            0
        } else {
            HIT1_FLAG_HAS_TRANSFORMS
        };
        words[3] = total as u32;
        words[4] = n as u32;
        words[5] = node_offset as u32;
        words[6] = children.len() as u32;
        words[7] = child_offset as u32;
        words[8] = self.styles.len() as u32;
        words[9] = style_offset as u32;
        words[10] = box_rows.len() as u32;
        words[11] = box_offset as u32;
        words[12] = self.transforms.len() as u32;
        words[13] = transform_offset as u32;

        for (i, node) in self.nodes.iter().enumerate() {
            let base = node_offset + i * HIT1_NODE_STRIDE_U32;
            words[base] = match node.parent {
                Some(p) => p as u32,
                None => (-1i32) as u32,
            };
            words[base + 1] = child_start[i] as u32;
            words[base + 2] = child_count[i] as u32;
            words[base + 3] = node.node_id as u32;
            words[base + 4] = match node.style_row {
                Some(s) => s as u32,
                None => HIT1_AUX_NONE,
            };
            words[base + 5] = box_start[i] as u32;
            words[base + 6] = box_count[i] as u32;
            words[base + 7] = node.kind;
            words[base + 8] = node.flags;
            words[base + 9] = match node.transform_row {
                Some(t) => t as u32,
                None => HIT1_AUX_NONE,
            };
        }
        if !children.is_empty() {
            for (i, &c) in children.iter().enumerate() {
                words[child_offset_raw + i] = c;
            }
        }
        if !self.styles.is_empty() {
            for (i, style) in self.styles.iter().enumerate() {
                let row = style.to_words();
                let base = style_offset_raw + i * HIT1_STYLE_STRIDE_U32;
                words[base..base + HIT1_STYLE_STRIDE_U32].copy_from_slice(&row);
            }
        }
        if !box_rows.is_empty() {
            for (i, row) in box_rows.iter().enumerate() {
                let base = box_offset_raw + i * HIT1_BOX_STRIDE_U32;
                words[base..base + HIT1_BOX_STRIDE_U32].copy_from_slice(row);
            }
        }
        if !self.transforms.is_empty() {
            for (i, t) in self.transforms.iter().enumerate() {
                let row = t.to_row();
                let base = transform_offset_raw + i * HIT1_TRANSFORM_STRIDE_U32;
                words[base..base + HIT1_TRANSFORM_STRIDE_U32].copy_from_slice(&row);
            }
        }

        Built {
            words,
            node_offset,
            child_offset,
            style_offset,
            box_offset,
            transform_offset,
            node_count: n,
            child_count: children.len(),
            style_count: self.styles.len(),
            box_count: box_rows.len(),
            transform_count: self.transforms.len(),
        }
    }
}
